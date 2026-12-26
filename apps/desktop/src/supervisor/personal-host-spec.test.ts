import { describe, expect, it } from "vitest";
import { createId } from "@opensteer/core";
import {
  personalCredentialKeySecret,
  personalCredentialKeySource,
} from "@opensteer/shared/processSecrets";
import { hostSpec } from "./personal-deployment-supervisor.js";

/*
 * The Host's environment is built from nothing: only what the supervisor names reaches it. The
 * authorities a person added for Node (`NODE_EXTRA_CA_CERTS`) are one such name, passed only when
 * the app's own environment carried them, so a Home behind a company's TLS inspection can reach
 * its account service; nothing else from the app's environment follows.
 */

function spec(extraCertificateAuthorities?: string | null, track?: "beta" | "stable") {
  return hostSpec(
    {
      assets: {
        webDistribution: {
          directory: "/runtime/web",
          hostVersion: "0.1.219",
          manifestPath: "/runtime/web/manifest.json",
        },
      },
      entrypoints: { host: "/runtime/host", postgres: "/runtime/postgresql/bin/postgres" },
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
      credentialKeyPath: "/data/credential.key",
      hostDataDirectory: "/data/host",
      hostPrivateKeyPath: "/data/host.key",
      hostPublicKeyPath: "/data/host.pub",
    } as never,
    {
      credentialKey: "c".repeat(43),
      databasePassword: "database-password",
      hostAuthSecret: "auth-secret",
      messagingEnrollmentToken: "messaging-enrollment",
    } as never,
    "owner-claim",
    "https://account.opensteer.example",
    null,
    false,
    null,
    null,
    extraCertificateAuthorities,
    null,
    { token: "demand-token", url: "http://127.0.0.1:45213/ensure-messaging" },
    track,
  );
}

describe("the Host's environment", () => {
  it("passes the installed desktop track and defaults to stable", () => {
    expect(spec().environment.OPENSTEER_RELEASE_TRACK).toBe("stable");
    expect(spec(null, "beta").environment.OPENSTEER_RELEASE_TRACK).toBe("beta");
  });

  it("delivers every secret only through the startup pipe", () => {
    const { secretInput, ...visible } = spec();
    expect(visible.environment.OPENSTEER_CREDENTIAL_KEY_PATH).toBe(personalCredentialKeySource);
    expect(secretInput).toEqual({
      [personalCredentialKeySecret]: "c".repeat(43),
      OPENSTEER_AUTH_SECRET: "auth-secret",
      OPENSTEER_DATABASE_URL: expect.stringContaining(":database-password@"),
      OPENSTEER_INITIAL_MESSAGING_RUNNER_ENROLLMENT_TOKEN: "messaging-enrollment",
      OPENSTEER_LOCAL_OWNER_CLAIM_TOKEN: "owner-claim",
      OPENSTEER_MESSAGING_DEMAND_TOKEN: "demand-token",
    });
    // The environment and arguments of the running Host hold none of them.
    const readable = JSON.stringify(visible);
    for (const secret of [
      "c".repeat(43),
      "auth-secret",
      "database-password",
      "messaging-enrollment",
      "owner-claim",
      "demand-token",
    ])
      expect(readable).not.toContain(secret);
  });

  it("starts this Mac's own Opensteer as a managed main computer with the bundled PostgreSQL tools", () => {
    const { environment } = spec();
    expect(environment.OPENSTEER_MAIN_COMPUTER).toBe("mac");
    expect(environment.OPENSTEER_POSTGRES_BIN_DIR).toBe("/runtime/postgresql/bin");
  });

  it("carries the authorities added for Node when the app's environment did", () => {
    expect(spec("/etc/company/roots.pem").environment["NODE_EXTRA_CA_CERTS"]).toBe(
      "/etc/company/roots.pem",
    );
  });

  it("carries none when the app's did not", () => {
    expect(spec().environment).not.toHaveProperty("NODE_EXTRA_CA_CERTS");
    expect(spec(null).environment).not.toHaveProperty("NODE_EXTRA_CA_CERTS");
  });

  it("takes nothing else from the app's own environment", () => {
    const before = process.env["NODE_OPTIONS"];
    process.env["NODE_OPTIONS"] = "--require /tmp/anything.js";
    try {
      const { environment, secretInput } = spec("/etc/company/roots.pem");
      expect({ ...environment, ...secretInput }).not.toHaveProperty("NODE_OPTIONS");
    } finally {
      if (before === undefined) delete process.env["NODE_OPTIONS"];
      else process.env["NODE_OPTIONS"] = before;
    }
  });
});
