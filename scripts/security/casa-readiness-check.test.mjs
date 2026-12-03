import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkAccountManifests,
  checkBrowserHeaders,
  checkGoogleTemplates,
} from "./casa-readiness-check.mjs";

function accountResources() {
  const securityContext = {
    allowPrivilegeEscalation: false,
    readOnlyRootFilesystem: true,
    capabilities: { drop: ["ALL"] },
  };
  const metadata = { name: "account", namespace: "opensteer-system" };
  const labels = { "app.kubernetes.io/name": "account" };
  const secretMount = { name: "runtime-secrets", mountPath: "/var/run/opensteer-runtime" };
  const pod = {
    securityContext: { runAsNonRoot: true, runAsUser: 10001 },
    containers: [
      {
        name: "account",
        securityContext: structuredClone(securityContext),
        volumeMounts: [{ ...secretMount, readOnly: true }],
        env: [
          {
            name: "OPENSTEER_GOOGLE_CLIENT_SECRET_FILE",
            value: "/var/run/opensteer-runtime/secrets/OPENSTEER_GOOGLE_CLIENT_SECRET",
          },
        ],
      },
    ],
    initContainers: [
      {
        name: "expand-runtime-secrets",
        securityContext,
        volumeMounts: [secretMount, { name: "raw-secrets", readOnly: true }],
      },
    ],
    volumes: [
      { name: "runtime-secrets", emptyDir: { medium: "Memory" } },
      { name: "raw-secrets", csi: { readOnly: true } },
    ],
  };
  return [
    { kind: "Deployment", metadata, spec: { template: { metadata: { labels }, spec: pod } } },
    {
      kind: "NetworkPolicy",
      metadata,
      spec: {
        podSelector: { matchLabels: { ...labels } },
        policyTypes: ["Ingress", "Egress"],
        ingress: [{ ports: [{ port: 4142 }] }],
        egress: [{ to: [{ ipBlock: { cidr: "203.0.113.0/24" } }], ports: [{ port: 443 }] }],
      },
    },
  ];
}

test("requires keyless pod configuration, tmpfs and a NetworkPolicy that selects Account", () => {
  const resources = accountResources();
  assert.deepEqual(checkAccountManifests(resources), []);
  const [deployment, network] = resources;
  const pod = deployment.spec.template.spec;
  pod.securityContext.runAsNonRoot = false;
  pod.volumes[0].emptyDir.medium = "";
  pod.volumes[1].csi.readOnly = false;
  pod.containers[0].securityContext.capabilities.add = ["NET_ADMIN"];
  network.spec.podSelector.matchLabels["app.kubernetes.io/name"] = "unrelated";
  pod.containers[0].env.push({ name: "OPENSTEER_GOOGLE_CLIENT_SECRET", value: "synthetic-value" });
  resources.push({ kind: "Secret", data: { opaque: "c3ludGhldGlj" } });
  const failures = checkAccountManifests(resources).join("\n");
  for (const expected of [
    "non-root",
    "memory-backed",
    "read-only CSI",
    "drop all capabilities",
    "NetworkPolicy",
    "credential literal",
    "inline Kubernetes Secret",
  ]) {
    assert.match(failures, new RegExp(expected, "u"));
  }
  assert.doesNotMatch(failures, /synthetic-value|c3ludGhldGlj/u);
  assert.match(checkAccountManifests(accountResources().slice(0, 1)).join(), /NetworkPolicy/u);
});

test("requires the shared browser header function and its onSend hook", () => {
  const server = `import { secureBrowserResponse } from "../portal/browser-http.js";
  app.addHook("onSend", async (_request, reply) => { secureBrowserResponse(reply); });`;
  const headers = `reply.header("strict-transport-security", "max-age=31536000; includeSubDomains")
   .header("referrer-policy", "same-origin")
   .header("permissions-policy", "camera=(), microphone=(), geolocation=()")
   .header("content-security-policy", "frame-ancestors 'none'");`;
  assert.deepEqual(checkBrowserHeaders(server, headers), []);
  assert.match(
    checkBrowserHeaders(server.replace("onSend", "onRequest"), headers).join(),
    /response hook/u,
  );
  for (const header of [
    "strict-transport-security",
    "referrer-policy",
    "permissions-policy",
    "content-security-policy",
  ]) {
    assert.match(
      checkBrowserHeaders(server, headers.replace(header, "other-header")).join(),
      /must enforce/u,
    );
  }
});

test("accepts the source placeholder and the rendered passwordless Cloud SQL proxy URL", () => {
  const resources = accountResources();
  const data = { OPENSTEER_CONTROL_PLANE_DATABASE_URL: "@ACCOUNT_DATABASE_URL@" };
  resources.push({ kind: "ConfigMap", data });
  assert.deepEqual(checkAccountManifests(resources), []);
  data.OPENSTEER_CONTROL_PLANE_DATABASE_URL =
    "postgresql://iam-user@127.0.0.1:5432/account?sslmode=disable";
  assert.deepEqual(checkAccountManifests(resources), []);
  data.OPENSTEER_CONTROL_PLANE_DATABASE_URL =
    "postgresql://iam-user:synthetic-value@127.0.0.1:5432/account";
  assert.match(checkAccountManifests(resources).join(), /credential material/u);
});

test("checks JSON embedded in a rendered ConfigMap", () => {
  const resources = accountResources();
  resources.push({
    kind: "ConfigMap",
    data: {
      "oauth-google-example.json": JSON.stringify({ nested: { clientSecret: "synthetic-value" } }),
    },
  });
  assert.match(checkAccountManifests(resources).join(), /credential material/u);
});

test("permits narrow Google scopes and secret references, and refuses full mailbox access", () => {
  assert.deepEqual(
    checkGoogleTemplates([
      { clientSecretEnv: "REVIEW_SECRET", scopes: ["https://www.googleapis.com/auth/gmail.send"] },
    ]),
    [],
  );
  const failures = checkGoogleTemplates([
    { providers: [{ clientSecret: "synthetic-value", scopes: ["https://mail.google.com/"] }] },
  ]).join();
  assert.match(failures, /prohibited mailbox scope/u);
  assert.match(failures, /credential literal/u);
  assert.doesNotMatch(failures, /synthetic-value/u);
  assert.match(checkGoogleTemplates([]).join(), /templates are missing/u);
});
