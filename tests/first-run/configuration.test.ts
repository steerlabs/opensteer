import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createId } from "../../packages/core/src/index.js";
import { parseHostConfig } from "../../packages/config/src/config.js";
import { loadControlPlaneConfig } from "../../apps/control-plane/src/config.js";
import { assertDesktopLaunch } from "../../apps/desktop/src/app/launch-policy.js";
import { readDesktopConfiguration } from "../../apps/desktop/src/config.js";
import { hostSpec } from "../../apps/desktop/src/supervisor/personal-deployment-supervisor.js";
import { accountServiceEnvironment } from "./account-service.js";
import { journeyAccountName, journeyAccountSpki } from "./account-tls.js";
import { journeyAppEnvironment } from "./app-environment.js";

/*
 * Everything the first-run journey hands the product, read by the product's own configuration
 * readers on this Mac before a VM runs it: the account service's configuration as the journey
 * starts it, the Mac app's environment as the journey launches it, and the Host's environment as
 * the app's supervisor would start it from that (`hostSpec`). A value the product refuses fails
 * here; run 20261122T191206Z-10329791 found the Host refusing the issuer only in the VM.
 */

const root = mkdtempSync(path.join(tmpdir(), "first-run-configuration-"));
/** Where the guest step writes the fixture authority's certificate. */
const authorityFile = path.join(root, "opensteer-job", "fixture-authority", "ca.pem");

/** The account service exactly as `startJourneyAccountService` configures it. */
function accountService() {
  return loadControlPlaneConfig(
    accountServiceEnvironment({
      databaseUrl: "postgresql://opensteer@127.0.0.1:5432/first_run_settled",
      port: 45_210,
      // As the journey serves it in the guest: its TLS front under the fixture name.
      publicOrigin: `https://${journeyAccountName}:45213`,
    }),
  );
}

/** The Mac app's configuration as the journey launches it. */
/** The fixture authority's files, made by the guest step's own script. */
const files = path.join(root, "authority-files");
execFileSync("/bin/bash", [
  path.resolve(import.meta.dirname, "../../scripts/test-vm/fixture-authority-files.sh"),
  files,
  "Opensteer journey fixture authority",
  journeyAccountName,
]);

function desktop() {
  const account = accountService();
  return readDesktopConfiguration({
    appDataDirectory: path.join(root, "app-data"),
    defaultMode: "development",
    environment: journeyAppEnvironment({
      accountCertificate: readFileSync(path.join(files, "account.pem"), "utf8"),
      accountOrigin: account.publicOrigin.origin,
      dataDirectory: path.join(root, "data"),
      extraCertificateAuthorities: authorityFile,
      portalOrigin: account.portalOrigin.origin,
      runtime: path.join(root, "runtime"),
    }),
    packaged: false,
    resourcesDirectory: path.join(root, "resources"),
  });
}

/** The Host's environment as the supervisor starts it, for the issuer and portal it is given. */
function hostEnvironment(
  accountIssuer: string | null,
  portalOrigin: string | null,
  extraCertificateAuthorities: string | null = null,
) {
  const spec = hostSpec(
    {
      assets: {
        webDistribution: {
          directory: path.join(root, "web"),
          hostVersion: "0.1.219",
          manifestPath: path.join(root, "web", "manifest.json"),
        },
      },
      entrypoints: {
        host: path.join(root, "host"),
        postgres: path.join(root, "postgres", "bin", "postgres"),
      },
    } as never,
    {
      deploymentId: createId("deployment"),
      environmentId: createId("environment"),
      hostInstanceId: createId("hostInstance"),
      hostKeyFingerprint: `sha256:${"A".repeat(43)}`,
      hostPort: 45_211,
      name: "Studio Mac",
      postgresPort: 45_212,
    } as never,
    {
      credentialKeyPath: path.join(root, "credential.key"),
      hostDataDirectory: path.join(root, "host-data"),
      hostPrivateKeyPath: path.join(root, "host.key"),
      hostPublicKeyPath: path.join(root, "host.pub"),
    } as never,
    {
      databasePassword: "first-run-journey-database",
      hostAuthSecret: "first-run-journey-auth-secret-0123456789abcdef",
      messagingEnrollmentToken: "first-run-journey-messaging-enrollment-token",
    } as never,
    "first-run-journey-owner-claim-token-0123456789",
    accountIssuer,
    portalOrigin,
    false,
    null,
    null,
    extraCertificateAuthorities,
  );
  return { ...spec.environment, ...spec.secretEnvironment };
}

describe("what the first-run journey hands the product", () => {
  it("is an account service configuration the account service accepts", () => {
    expect(() => accountService()).not.toThrow();
  });

  it("is a Mac app environment the Mac app accepts", () => {
    const loaded = desktop();
    expect(loaded.config.accountUrl).not.toBeNull();
    expect(loaded.config.portalUrl).not.toBeNull();
  });

  it("is, but for the issuer, a Host environment the Host accepts", () => {
    // The same environment with an issuer the rule admits: everything else the journey causes is
    // accepted, so the issuer is the one value in question.
    const portal = new URL(String(desktop().config.portalUrl)).origin;
    expect(() =>
      parseHostConfig(hostEnvironment("https://account.opensteer.example", portal)),
    ).not.toThrow();
  });

  // Run 20261122T191206Z-10329791: the Host refused a loopback HTTP issuer. Served under the
  // fixture name over HTTPS, the journey's account service is an issuer the Host accepts.
  it("gives the Host an issuer the Host accepts, and the authority that signed it", () => {
    const loaded = desktop();
    // As the supervisor takes it (`personal-deployment-supervisor.ts`: `new URL(...).origin`).
    const issuer = new URL(String(loaded.config.accountUrl)).origin;
    const portal = new URL(String(loaded.config.portalUrl)).origin;
    expect(issuer).toBe(`https://${journeyAccountName}:45213`);
    expect(loaded.config.extraCertificateAuthorities).toBe(authorityFile);
    const host = hostEnvironment(issuer, portal, loaded.config.extraCertificateAuthorities);
    expect(host["NODE_EXTRA_CA_CERTS"]).toBe(authorityFile);
    expect(parseHostConfig(host).personalAccountIssuer?.origin).toBe(issuer);
  });

  // The app's account session accepts the account service's one key (`electron-service-network.ts`),
  // which the app reads from the journey's environment in a development launch; the launch itself
  // carries no certificate switch, which no launch accepts.
  it("is a plain launch, with the account service's key for the account session alone", () => {
    const argv = [
      "/opensteer/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
      "/opensteer/apps/desktop",
    ];
    expect(() =>
      assertDesktopLaunch({
        argv,
        callbackScheme: "com.opensteer.opensteer",
        environment: {},
        packaged: false,
      }),
    ).not.toThrow();
    expect(desktop().config.accountCertificateKey).toBe(
      journeyAccountSpki(readFileSync(path.join(files, "account.pem"), "utf8")),
    );
  });
});
