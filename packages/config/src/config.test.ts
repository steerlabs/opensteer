import { readFileSync } from "node:fs";
import {
  createId,
  opensteerHostNativeOAuthClients,
  opensteerMobileHostOAuthCallback,
} from "@opensteer/core";
import {
  encodeProcessSecrets,
  personalCredentialKeySecret,
} from "@opensteer/shared/processSecrets";
import { digestSecret } from "@opensteer/shared/secretDigest";
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  deriveHostExposure,
  assertHostConfigInvariants,
  hostTrustedProxy,
  parseHostConfig,
  parseRunnerConfig,
  resolveRunnerNodeExecutable,
} from "./index.js";

const token = "a".repeat(32);

const localHostEnvironment = {
  OPENSTEER_AUTH_SECRET: "identity-secret-that-is-at-least-thirty-two-bytes",
  OPENSTEER_DATABASE_URL: "postgres://localhost/opensteer",
  OPENSTEER_CANONICAL_ORIGIN: "http://localhost:4310",
  OPENSTEER_LOCAL_OWNER_CLAIM_TOKEN: token,
} as const;

const hostEnvironment = {
  ...localHostEnvironment,
  OPENSTEER_DEPLOYMENT_KIND: "personal",
} as const;

/** The axes a Home that anything on the network can reach has to declare. */
const networkedHostEnvironment = {
  OPENSTEER_AUTH_SECRET: "identity-secret-that-is-at-least-thirty-two-bytes",
  OPENSTEER_DATABASE_URL: "postgres://localhost/opensteer",
  OPENSTEER_DEPLOYMENT_KIND: "personal",
  OPENSTEER_BIND_ADDRESS: "0.0.0.0",
  OPENSTEER_CANONICAL_ORIGIN: "https://opensteer.example.com",
  OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN: "home-setup-code".padEnd(40, "x"),
} as const;

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe("configuration", () => {
  it("uses explicit local defaults without weakening production keys", () => {
    const config = parseHostConfig(localHostEnvironment);
    expect(config.bindAddress).toBe("127.0.0.1");
    expect(config.canonicalOrigin).toEqual(new URL("http://localhost:4310"));
    expect(config.deploymentShape).toEqual({ kind: "personal" });
    expect(config.personal).toMatchObject({
      environmentId: "env_00000000-0000-4000-8000-000000000001",
    });
    expect(config.browserRuntime).toEqual({ attachKeyId: "host-v1" });
    expect(config.identity.signupPolicy).toBe("invite-only");
    expect(config.identity.localPasswordEnabled).toBe(true);
    expect(config.identity.nativeOAuth).toBeUndefined();
  });

  it("names the PostgreSQL tools' directory only when configured", () => {
    expect(parseHostConfig(localHostEnvironment).postgresBinDirectory).toBeUndefined();
    expect(
      parseHostConfig({ ...localHostEnvironment, OPENSTEER_POSTGRES_BIN_DIR: "/opt/postgres/bin" })
        .postgresBinDirectory,
    ).toBe("/opt/postgres/bin");
  });

  it("is a Mac main computer only when the desktop app says so, and never on a server", () => {
    expect(parseHostConfig(localHostEnvironment).mainComputer).toBeUndefined();
    expect(
      parseHostConfig({ ...localHostEnvironment, OPENSTEER_MAIN_COMPUTER: "mac" }).mainComputer,
    ).toBe("mac");
    expect(() =>
      parseHostConfig({ ...localHostEnvironment, OPENSTEER_MAIN_COMPUTER: "server" }),
    ).toThrow();
  });

  it("allows production HTTP only for an exact loopback Personal Host", () => {
    const personal = {
      ...localHostEnvironment,
      OPENSTEER_CANONICAL_ORIGIN: "http://127.0.0.1:4310",
      OPENSTEER_CREDENTIAL_KEY_PATH: "/keys/credentials.key",
      OPENSTEER_DEPLOYMENT_ID: createId("deployment"),
      OPENSTEER_DEPLOYMENT_KIND: "personal",
      OPENSTEER_HOST_INSTANCE_ID: createId("hostInstance"),
      OPENSTEER_HOST_KEY_FINGERPRINT: `sha256:${"A".repeat(43)}`,
      OPENSTEER_HOST_PRIVATE_KEY_PATH: "/keys/host.key",
      OPENSTEER_HOST_PUBLIC_KEY_PATH: "/keys/host.pub",
      OPENSTEER_LOCAL_PASSWORD_ENABLED: "false",
      OPENSTEER_LOCAL_OWNER_CLAIM_TOKEN: "personal-owner-claim".padEnd(32, "x"),
      OPENSTEER_HOSTING_ENVIRONMENT_ID: createId("environment"),
      OPENSTEER_MODE: "production",
    } as const;

    let missingDistribution: unknown;
    try {
      parseHostConfig(personal);
    } catch (error) {
      missingDistribution = error;
    }
    expect(missingDistribution).toMatchObject({
      code: "packaged-personal-web-distribution-required",
    });
    expect(
      parseHostConfig({
        ...personal,
        OPENSTEER_HOST_RELEASE_VERSION: "1.2.3",
        OPENSTEER_WEB_DISTRIBUTION_DIRECTORY: "/release/web",
        OPENSTEER_WEB_DISTRIBUTION_MANIFEST: "/release/web/opensteer-web.json",
      }).webDistribution,
    ).toEqual({
      directory: "/release/web",
      expectedHostVersion: "1.2.3",
      manifestPath: "/release/web/opensteer-web.json",
    });
    expect(() =>
      parseHostConfig({
        ...personal,
        OPENSTEER_WEB_DISTRIBUTION_DIRECTORY: "/release/web",
      }),
    ).toThrow(/must be configured together/u);
    expect(() =>
      parseHostConfig({
        ...personal,
        OPENSTEER_HOST_RELEASE_VERSION: "1.2.3",
        OPENSTEER_WEB_DISTRIBUTION_DIRECTORY: "relative/web",
        OPENSTEER_WEB_DISTRIBUTION_MANIFEST: "/release/web/opensteer-web.json",
      }),
    ).toThrow(/absolute paths/u);
    expect(() =>
      parseHostConfig({
        ...hostEnvironment,
        OPENSTEER_HOST_RELEASE_VERSION: "1.2.3",
        OPENSTEER_WEB_DISTRIBUTION_DIRECTORY: "/release/web",
        OPENSTEER_WEB_DISTRIBUTION_MANIFEST: "/release/web/opensteer-web.json",
      }),
    ).toThrow(/production Host/u);
    expect(() =>
      parseHostConfig({
        ...hostEnvironment,
        OPENSTEER_HOST_RELEASE_VERSION: "1.2.3",
        OPENSTEER_WEB_DISTRIBUTION_DIRECTORY: "relative/web",
        OPENSTEER_WEB_DISTRIBUTION_MANIFEST: "relative/web/opensteer-web.json",
      }),
    ).toThrow(/production Host with absolute paths/u);
    expect(() =>
      parseHostConfig({
        ...personal,
        OPENSTEER_BIND_ADDRESS: "0.0.0.0",
        OPENSTEER_CANONICAL_ORIGIN: "http://opensteer.internal:4310",
      }),
    ).toThrow(/must use HTTPS in production/u);
  });

  it("rejects incomplete explicit Deployment identities", () => {
    expect(() =>
      parseHostConfig({
        ...localHostEnvironment,
        OPENSTEER_DEPLOYMENT_ID: createId("deployment"),
        OPENSTEER_DEPLOYMENT_KIND: "personal",
      }),
    ).toThrow(/must be configured together/u);
  });

  it("requires the Desktop-held owner proof only for unmanaged Personal loopback", () => {
    const personal = {
      ...localHostEnvironment,
      OPENSTEER_DEPLOYMENT_KIND: "personal",
    } as const;
    expect(() =>
      parseHostConfig({ ...personal, OPENSTEER_LOCAL_OWNER_CLAIM_TOKEN: undefined }),
    ).toThrow(/requires an app-held local owner claim/u);
    expect(
      parseHostConfig({
        ...personal,
        OPENSTEER_LOCAL_OWNER_CLAIM_TOKEN: "personal-owner-claim".padEnd(32, "x"),
      }).identity.localOwnerClaimToken,
    ).toHaveLength(32);
    expect(() =>
      parseHostConfig({
        ...networkedHostEnvironment,
        OPENSTEER_LOCAL_OWNER_CLAIM_TOKEN: "misplaced-owner-claim".padEnd(32, "x"),
      }),
    ).toThrow(/allowed only for an unmanaged loopback Personal Host/u);
  });

  it("takes the desktop's secrets from their descriptor, and a credential key only from there", () => {
    const { OPENSTEER_AUTH_SECRET, OPENSTEER_DATABASE_URL, ...visible } = localHostEnvironment;
    const directory = mkdtempSync(join(tmpdir(), "opensteer-config-"));
    temporaryDirectories.push(directory);
    const file = join(directory, "secrets");
    writeFileSync(
      file,
      encodeProcessSecrets({
        OPENSTEER_AUTH_SECRET,
        OPENSTEER_DATABASE_URL,
        [personalCredentialKeySecret]: "handed-over",
      }),
    );
    const descriptor = openSync(file, "r");
    try {
      const environment: NodeJS.ProcessEnv = {
        ...visible,
        OPENSTEER_SECRETS_FD: String(descriptor),
        [personalCredentialKeySecret]: "from-the-environment",
      };
      const config = parseHostConfig(environment);
      expect(config.authSecret).toBe(OPENSTEER_AUTH_SECRET);
      expect(config.databaseUrl).toBe(OPENSTEER_DATABASE_URL);
      expect(config.credentialKey).toBe("handed-over");
      expect(environment).not.toHaveProperty("OPENSTEER_SECRETS_FD");
    } finally {
      closeSync(descriptor);
    }
    expect(
      parseHostConfig({ ...localHostEnvironment, [personalCredentialKeySecret]: "ambient" }),
    ).not.toHaveProperty("credentialKey");
  });

  it("refuses supplying the same secret in both the startup descriptor and a *_FILE", () => {
    const { OPENSTEER_AUTH_SECRET, ...visible } = localHostEnvironment;
    const directory = mkdtempSync(join(tmpdir(), "opensteer-config-"));
    temporaryDirectories.push(directory);
    const secretsFile = join(directory, "secrets");
    const authFile = join(directory, "auth-secret");
    writeFileSync(secretsFile, encodeProcessSecrets({ OPENSTEER_AUTH_SECRET }));
    writeFileSync(authFile, `${OPENSTEER_AUTH_SECRET}\n`);
    const descriptor = openSync(secretsFile, "r");
    try {
      expect(() =>
        parseHostConfig({
          ...visible,
          OPENSTEER_AUTH_SECRET_FILE: authFile,
          OPENSTEER_SECRETS_FD: String(descriptor),
        }),
      ).toThrow(/Configure exactly one of OPENSTEER_AUTH_SECRET or OPENSTEER_AUTH_SECRET_FILE/u);
    } finally {
      closeSync(descriptor);
    }
  });

  it("still reads an older supervisor's split secrets: credential key on fd and other secrets in env", () => {
    const directory = mkdtempSync(join(tmpdir(), "opensteer-config-"));
    temporaryDirectories.push(directory);
    const file = join(directory, "secrets");
    writeFileSync(
      file,
      encodeProcessSecrets({ [personalCredentialKeySecret]: "older-supervisor-key" }),
    );
    const descriptor = openSync(file, "r");
    try {
      const config = parseHostConfig({
        ...localHostEnvironment,
        OPENSTEER_SECRETS_FD: String(descriptor),
      });
      expect(config.authSecret).toBe(localHostEnvironment.OPENSTEER_AUTH_SECRET);
      expect(config.databaseUrl).toBe(localHostEnvironment.OPENSTEER_DATABASE_URL);
      expect(config.credentialKey).toBe("older-supervisor-key");
    } finally {
      closeSync(descriptor);
    }
  });

  it("requires explicit deployment axes in production", () => {
    expect(() =>
      parseHostConfig({
        ...localHostEnvironment,
        OPENSTEER_MODE: "production",
        OPENSTEER_CANONICAL_ORIGIN: "https://opensteer.example.com",
      }),
    ).toThrow(/requires OPENSTEER_DEPLOYMENT_KIND/u);

    const productionConfig = parseHostConfig({
      ...networkedHostEnvironment,
      OPENSTEER_CREDENTIAL_KEY_PATH: "/keys/credentials.key",
      OPENSTEER_HOST_PRIVATE_KEY_PATH: "/keys/host.key",
      OPENSTEER_HOST_PUBLIC_KEY_PATH: "/keys/host.pub",
      OPENSTEER_HOST_RELEASE_VERSION: "1.2.3",
      OPENSTEER_HOSTING_ENVIRONMENT_ID: createId("environment"),
      OPENSTEER_MODE: "production",
      OPENSTEER_WEB_DISTRIBUTION_DIRECTORY: "/release/web",
      OPENSTEER_WEB_DISTRIBUTION_MANIFEST: "/release/web/opensteer-web.json",
    });
    expect(productionConfig.deploymentShape).toEqual({
      kind: "personal" as const,
    });
    expect(
      parseHostConfig({
        ...networkedHostEnvironment,
        OPENSTEER_CREDENTIAL_KEY_PATH: "/keys/credentials.key",
        OPENSTEER_HOST_PRIVATE_KEY_PATH: "/keys/host.key",
        OPENSTEER_HOST_PUBLIC_KEY_PATH: "/keys/host.pub",
        OPENSTEER_HOST_RELEASE_VERSION: "1.2.3",
        OPENSTEER_HOSTING_ENVIRONMENT_ID: createId("environment"),
        OPENSTEER_MODE: "production",
        OPENSTEER_WEB_DISTRIBUTION_DIRECTORY: "/release/web",
        OPENSTEER_WEB_DISTRIBUTION_MANIFEST: "/release/web/opensteer-web.json",
      }).webDistribution,
    ).toEqual({
      directory: "/release/web",
      expectedHostVersion: "1.2.3",
      manifestPath: "/release/web/opensteer-web.json",
    });
  });

  it("lets a browser-only self-host disable the native app authorization surface", () => {
    const config = parseHostConfig({
      ...hostEnvironment,
      OPENSTEER_NATIVE_OAUTH_ENABLED: "false",
    });
    expect(config.identity.nativeOAuth).toBeUndefined();
  });

  it("always registers the closed first-party native OAuth allowlist", () => {
    expect(
      parseHostConfig({
        ...networkedHostEnvironment,
        OPENSTEER_NATIVE_OAUTH_CLIENTS: JSON.stringify([
          {
            application: "mobile",
            clientId: "operator-invented-client",
            displayName: "Operator client",
            redirectUris: [opensteerMobileHostOAuthCallback],
            softwareId: "operator-client",
          },
        ]),
      }).identity.nativeOAuth?.clients,
    ).toEqual(opensteerHostNativeOAuthClients);
  });

  it("keeps a Personal Deployment off its own OAuth authorization server", () => {
    const personalEnvironment = {
      ...localHostEnvironment,
      OPENSTEER_DEPLOYMENT_KIND: "personal",
      OPENSTEER_LOCAL_OWNER_CLAIM_TOKEN: "personal-owner-claim".padEnd(32, "x"),
    } as const;
    const personal = parseHostConfig(personalEnvironment);
    expect(personal.identity.nativeOAuth).toBeUndefined();
    expect(() => assertHostConfigInvariants(personal)).not.toThrow();

    expect(() =>
      parseHostConfig({ ...personalEnvironment, OPENSTEER_NATIVE_OAUTH_ENABLED: "true" }),
    ).toThrow(/loopback Personal Host cannot serve native OAuth/u);
    expect(
      parseHostConfig({ ...networkedHostEnvironment, OPENSTEER_NATIVE_OAUTH_ENABLED: "true" })
        .identity.nativeOAuth?.clients,
    ).toEqual(opensteerHostNativeOAuthClients);
  });

  it("rejects undersized identity and setup secrets", () => {
    expect(() =>
      parseHostConfig({ ...hostEnvironment, OPENSTEER_AUTH_SECRET: "too-short" }),
    ).toThrow();
    expect(() =>
      parseHostConfig({
        ...hostEnvironment,
        OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN: "too-short",
      }),
    ).toThrow();
    expect(() =>
      parseHostConfig({
        ...hostEnvironment,
        OPENSTEER_INITIAL_MESSAGING_RUNNER_ENROLLMENT_TOKEN: "too-short",
      }),
    ).toThrow();
  });

  it("accepts loopback messaging demand hook config and rejects non-loopback URLs", () => {
    const token = "d".repeat(64);
    const parsed = parseHostConfig({
      ...hostEnvironment,
      OPENSTEER_MESSAGING_DEMAND_URL: "http://127.0.0.1:43210/ensure-messaging",
      OPENSTEER_MESSAGING_DEMAND_TOKEN: token,
    });
    expect(parsed.messagingDemand?.url.href).toBe("http://127.0.0.1:43210/ensure-messaging");
    expect(parsed.messagingDemand?.token).toBe(token);
    expect(() =>
      parseHostConfig({
        ...hostEnvironment,
        OPENSTEER_MESSAGING_DEMAND_URL: "https://example.com/ensure-messaging",
        OPENSTEER_MESSAGING_DEMAND_TOKEN: token,
      }),
    ).toThrow(/loopback/);
  });

  it("rejects shipped placeholders instead of treating them as secrets", () => {
    expect(() =>
      parseHostConfig({
        ...hostEnvironment,
        OPENSTEER_AUTH_SECRET: "replace-with-at-least-32-random-characters",
      }),
    ).toThrow(/setup:local/);
  });

  it("requires an asymmetric host key pair in production", () => {
    expect(() =>
      parseHostConfig({
        ...networkedHostEnvironment,
        OPENSTEER_FILES_SERVICE_URL: "http://files:4315",
        OPENSTEER_HOSTING_ENVIRONMENT_ID: createId("environment"),
        OPENSTEER_MODE: "production",
      }),
    ).toThrow(/requires OPENSTEER_HOST_PRIVATE_KEY_PATH/);
  });

  it("resolves one explicit Node executable and never falls back from Electron", () => {
    expect(
      resolveRunnerNodeExecutable("/opt/opensteer/node", {
        electronVersion: "43.3.0",
        execPath: "/Applications/Opensteer.app/Contents/MacOS/Opensteer",
      }),
    ).toBe("/opt/opensteer/node");
    expect(
      resolveRunnerNodeExecutable(undefined, {
        electronVersion: undefined,
        execPath: "/usr/local/bin/node",
      }),
    ).toBe("/usr/local/bin/node");
    expect(() =>
      resolveRunnerNodeExecutable(undefined, {
        electronVersion: "43.3.0",
        execPath: "/Applications/Opensteer.app/Contents/MacOS/Opensteer",
      }),
    ).toThrow(/OPENSTEER_NODE_EXECUTABLE/u);
    expect(() =>
      parseRunnerConfig({
        OPENSTEER_HOST_URL: "http://127.0.0.1:4310",
        OPENSTEER_NODE_EXECUTABLE: "relative-node",
      }),
    ).toThrow(/absolute path/u);
  });

  it("requires every production Runner to declare its Deployment axes", () => {
    expect(() =>
      parseRunnerConfig({
        OPENSTEER_HOST_URL: "https://host.example",
        OPENSTEER_MODE: "production",
      }),
    ).toThrow(/requires OPENSTEER_DEPLOYMENT_KIND/u);
  });

  it("allows production plaintext only on loopback", () => {
    const personal = parseRunnerConfig({
      OPENSTEER_DEPLOYMENT_KIND: "personal",
      OPENSTEER_HOST_URL: "http://127.0.0.1:4310",
      OPENSTEER_MODE: "production",
    });
    expect(personal.deploymentShape).toEqual({
      kind: "personal" as const,
    });

    expect(
      parseRunnerConfig({
        OPENSTEER_DEPLOYMENT_KIND: "personal",
        OPENSTEER_HOST_URL: "http://127.0.0.1:4310",
        OPENSTEER_MODE: "production",
      }).hostUrl,
    ).toEqual(new URL("http://127.0.0.1:4310"));
    expect(() =>
      parseRunnerConfig({
        OPENSTEER_DEPLOYMENT_KIND: "personal",
        OPENSTEER_HOST_URL: "https://personal.example",
        OPENSTEER_MODE: "production",
      }),
    ).toThrow(/requires a loopback OPENSTEER_HOST_URL/u);
  });

  it("keeps the Personal loopback rule on the Main Runner alone", () => {
    // Every other computer on a Personal Deployment is reachable-only and
    // connects to the signed access route, which is an HTTPS origin.
    for (const runnerKind of ["local", "managed"] as const) {
      expect(
        parseRunnerConfig({
          OPENSTEER_DEPLOYMENT_KIND: "personal",
          OPENSTEER_HOST_URL: "https://personal.example",
          OPENSTEER_MODE: "production",
          OPENSTEER_RUNNER_KIND: runnerKind,
          OPENSTEER_RUNNER_MODULES: "shell",
        }).hostUrl,
      ).toEqual(new URL("https://personal.example"));
    }
    expect(() =>
      parseRunnerConfig({
        OPENSTEER_DEPLOYMENT_KIND: "personal",
        OPENSTEER_HOST_URL: "https://personal.example",
        OPENSTEER_MODE: "production",
        OPENSTEER_RUNNER_KIND: "main",
        OPENSTEER_RUNNER_MODULES: "shell",
      }),
    ).toThrow(/requires a loopback OPENSTEER_HOST_URL/u);
  });

  it("accepts a remote main only on an explicitly managed Personal computer", () => {
    const managed = {
      OPENSTEER_DEPLOYMENT_KIND: "personal",
      OPENSTEER_HOST_URL: "https://computer.example.com",
      OPENSTEER_MODE: "production",
      OPENSTEER_RUNNER_MANAGED_MAIN: "true",
      OPENSTEER_RUNNER_KIND: "main",
      OPENSTEER_RUNNER_MODULES: "agents,shell",
      OPENSTEER_ENVIRONMENT_ID: createId("environment"),
    };
    expect(parseRunnerConfig(managed)).toMatchObject({
      managedMain: true,
      environmentId: managed.OPENSTEER_ENVIRONMENT_ID,
      runnerKind: "main",
    });
    for (const patch of [
      { OPENSTEER_RUNNER_MANAGED_MAIN: undefined },
      { OPENSTEER_DEPLOYMENT_KIND: "server" },
      { OPENSTEER_DEPLOYMENT_KIND: "team" },
      { OPENSTEER_HOST_URL: "http://computer.example.com" },
      { OPENSTEER_HOST_URL: "https://127.0.0.1" },
      { OPENSTEER_RUNNER_KIND: "local" },
      { OPENSTEER_ENVIRONMENT_ID: undefined },
      { OPENSTEER_MODE: "development" },
    ]) {
      expect(() => parseRunnerConfig({ ...managed, ...patch })).toThrow();
    }
  });

  it("runs every module by default and narrows to the declared list", () => {
    const agentsEnvironment = {
      OPENSTEER_BROWSER_BRIDGE_TOKEN: "b".repeat(32),
      OPENSTEER_BROWSER_BRIDGE_URL: "http://127.0.0.1:4320",
      OPENSTEER_BROWSER_RUNTIME_ID: "browser-runtime-1",
      OPENSTEER_HOST_URL: "http://127.0.0.1:4310",
    } as const;

    const everything = parseRunnerConfig(agentsEnvironment);
    expect(everything.modules).toEqual(["agents", "browser", "integrations", "shell"]);
    expect(everything.browserBridge?.runtimeId).toBe("browser-runtime-1");

    // Order in the variable says nothing; the Runner runs the same two modules.
    const withoutBrowser = parseRunnerConfig({
      ...agentsEnvironment,
      OPENSTEER_RUNNER_MODULES: "shell, agents",
    });
    expect(withoutBrowser.modules).toEqual(["agents", "shell"]);
    expect(withoutBrowser.browserBridge).toBeUndefined();
  });

  it("starts a reach-only Runner from the settings the desktop actually sends", () => {
    // A computer that only offers shell receives no execution inputs at all:
    // no browser bridge or skills.
    const config = parseRunnerConfig({
      OPENSTEER_DEPLOYMENT_KIND: "personal",
      OPENSTEER_HOST_URL: "https://host.example",
      OPENSTEER_MODE: "production",
      OPENSTEER_NATIVE_FS_HELPER: "/Applications/Opensteer.app/helpers/opensteer-native-fs",
      OPENSTEER_NODE_EXECUTABLE: "/Applications/Opensteer.app/helpers/node",
      OPENSTEER_RUNNER_DATA_DIR: "/Users/person/Library/Application Support/Opensteer/runner",
      OPENSTEER_RUNNER_ENROLLMENT_TOKEN: token,
      OPENSTEER_RUNNER_KIND: "local",
      OPENSTEER_RUNNER_MODULES: "shell",
      OPENSTEER_RUNNER_NAME: "Alex's Mac mini",
    });

    expect(config.modules).toEqual(["shell"]);
    expect(config.enrollmentToken).toBe(token);
    expect(config.browserBridge).toBeUndefined();
  });

  it("allows a browser relay without execution", () => {
    const config = parseRunnerConfig({
      OPENSTEER_HOST_URL: "https://host.example",
      OPENSTEER_RUNNER_KIND: "local",
      OPENSTEER_RUNNER_MODULES: "browser",
    });
    expect(config.modules).toEqual(["browser"]);
  });

  it("takes the computer use bridge as a loopback pair or not at all", () => {
    const base = {
      OPENSTEER_HOST_URL: "https://host.example",
      OPENSTEER_RUNNER_KIND: "local",
      OPENSTEER_RUNNER_MODULES: "integrations",
    } as const;
    const token = "c".repeat(32);

    expect(parseRunnerConfig(base).computerUseBridge).toBeUndefined();
    expect(
      parseRunnerConfig({
        ...base,
        OPENSTEER_COMPUTER_USE_BRIDGE_TOKEN: token,
        OPENSTEER_COMPUTER_USE_BRIDGE_URL: "ws://127.0.0.1:4322/",
      }).computerUseBridge,
    ).toEqual({ token, url: new URL("ws://127.0.0.1:4322/") });
    // The desktop mints whichever spelling its own server speaks.
    expect(
      parseRunnerConfig({
        ...base,
        OPENSTEER_COMPUTER_USE_BRIDGE_TOKEN: token,
        OPENSTEER_COMPUTER_USE_BRIDGE_URL: "http://localhost:4322",
      }).computerUseBridge?.url,
    ).toEqual(new URL("http://localhost:4322"));

    for (const environment of [
      { OPENSTEER_COMPUTER_USE_BRIDGE_TOKEN: token },
      { OPENSTEER_COMPUTER_USE_BRIDGE_URL: "ws://127.0.0.1:4322/" },
    ]) {
      expect(() => parseRunnerConfig({ ...base, ...environment })).toThrow(
        /OPENSTEER_COMPUTER_USE_BRIDGE_URL and OPENSTEER_COMPUTER_USE_BRIDGE_TOKEN together/u,
      );
    }
    // A helper on another computer is a Mac nobody approved, and a credential
    // in a query string is a credential in every log between here and there.
    for (const url of [
      "ws://10.0.0.4:4322/",
      "wss://desktop.example/",
      "ws://127.0.0.1:4322/?token=x",
      "ws://user:secret@127.0.0.1:4322/",
    ]) {
      expect(() =>
        parseRunnerConfig({
          ...base,
          OPENSTEER_COMPUTER_USE_BRIDGE_TOKEN: token,
          OPENSTEER_COMPUTER_USE_BRIDGE_URL: url,
        }),
      ).toThrow(/OPENSTEER_COMPUTER_USE_BRIDGE_URL must be an uncredentialed loopback/u);
    }
  });

  it("refuses module lists that are not a unique subset", () => {
    for (const modules of ["", "agents,messaging", "agents,agents", "Agents", "agents shell"]) {
      expect(() =>
        parseRunnerConfig({
          OPENSTEER_HOST_URL: "https://host.example",
          OPENSTEER_RUNNER_MODULES: modules,
        }),
      ).toThrow(/OPENSTEER_RUNNER_MODULES|expected string to have/u);
    }
  });

  it("rejects Runner origins that cannot carry Host capability traffic", () => {
    expect(() =>
      parseRunnerConfig({
        OPENSTEER_DEPLOYMENT_KIND: "personal",
        OPENSTEER_HOST_URL: "https://host.example/path?query=true",
      }),
    ).toThrow(/HTTP\(S\) origin/u);
  });

  it("accepts self-host production axes", () => {
    const config = parseHostConfig({
      ...networkedHostEnvironment,
      OPENSTEER_CREDENTIAL_KEY_PATH: "/run/secrets/credential.key",
      OPENSTEER_HOST_PRIVATE_KEY_PATH: "/var/lib/opensteer/keys/host-private.pem",
      OPENSTEER_HOST_PUBLIC_KEY_PATH: "/var/lib/opensteer-public/host-public.pem",
      OPENSTEER_HOST_RELEASE_VERSION: "1.2.3",
      OPENSTEER_HOSTING_ENVIRONMENT_ID: createId("environment"),
      OPENSTEER_MODE: "production",
      OPENSTEER_WEB_DISTRIBUTION_DIRECTORY: "/release/web",
      OPENSTEER_WEB_DISTRIBUTION_MANIFEST: "/release/web/opensteer-web.json",
    });

    expect(config.canonicalOrigin).toEqual(
      new URL(networkedHostEnvironment.OPENSTEER_CANONICAL_ORIGIN),
    );
    expect(config.deploymentShape).toEqual({
      kind: "personal" as const,
    });
  });

  it("accepts exactly the reachable deployment kind and exposure combinations", () => {
    const personal = parseHostConfig({
      ...localHostEnvironment,
      OPENSTEER_DEPLOYMENT_KIND: "personal",
      OPENSTEER_LOCAL_OWNER_CLAIM_TOKEN: token,
    });
    expect(personal.deploymentShape).toEqual({
      kind: "personal",
    });
    expect(personal.exposure).toBe("loopback");

    const server = parseHostConfig({
      ...networkedHostEnvironment,
      OPENSTEER_HOSTING_ENVIRONMENT_ID: createId("environment"),
    });
    expect(server.deploymentShape).toEqual({
      kind: "personal",
    });
    expect(server.exposure).toBe("networked");

    const development = parseHostConfig(localHostEnvironment);
    expect(development.deploymentShape).toEqual({ kind: "personal" });
    expect(development.exposure).toBe("loopback");

    expect(() =>
      parseHostConfig({
        ...localHostEnvironment,
        OPENSTEER_BIND_ADDRESS: "0.0.0.0",
        OPENSTEER_CANONICAL_ORIGIN: "https://opensteer.example.com",
        OPENSTEER_DEPLOYMENT_KIND: "personal",
        OPENSTEER_LOCAL_OWNER_CLAIM_TOKEN: token,
        OPENSTEER_HOSTING_ENVIRONMENT_ID: createId("environment"),
      }),
    ).toThrow(/local owner claim token is allowed only for an unmanaged loopback Personal Host/u);
  });

  it("accepts an operator-held first-owner code only where enrollment establishes the owner", () => {
    const home = {
      ...networkedHostEnvironment,
      OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN: undefined,
      OPENSTEER_HOSTING_ENVIRONMENT_ID: createId("environment"),
    };
    const expected = { lifetimeSeconds: 24 * 60 * 60, tokenDigest: digestSecret(token) };
    expect(
      parseHostConfig({ ...home, OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN: token }).identity
        .initialOwnerEnrollment,
    ).toEqual(expected);
    expect(
      parseHostConfig({
        ...home,
        OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN_DIGEST: digestSecret(token),
      }).identity.initialOwnerEnrollment,
    ).toEqual(expected);
    const directory = mkdtempSync(join(tmpdir(), "opensteer-config-owner-digest-"));
    temporaryDirectories.push(directory);
    const digestFile = join(directory, "digest");
    writeFileSync(digestFile, `${digestSecret(token)}\n`, { mode: 0o600 });
    expect(
      parseHostConfig({ ...home, OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN_DIGEST_FILE: digestFile })
        .identity.initialOwnerEnrollment,
    ).toEqual(expected);
    expect(() =>
      parseHostConfig({
        ...home,
        OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN: token,
        OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN_DIGEST_FILE: digestFile,
      }),
    ).toThrow(/exactly one/u);
    for (const digest of [token, digestSecret(token).toUpperCase()])
      expect(() =>
        parseHostConfig({ ...home, OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN_DIGEST: digest }),
      ).toThrow();
    expect(() =>
      parseHostConfig({
        ...localHostEnvironment,
        OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN: token,
      }),
    ).toThrow(/Personal Host uses the app-held local owner claim/u);
  });

  it("rejects a portal origin that is not a bare, secure origin", () => {
    for (const value of [
      "https://beta.opensteer.com/portal",
      "https://beta.opensteer.com/?next=/",
      "https://user:password@beta.opensteer.com",
      "http://beta.opensteer.com",
    ]) {
      expect(() => parseHostConfig({ ...hostEnvironment, OPENSTEER_PORTAL_ORIGIN: value })).toThrow(
        /OPENSTEER_PORTAL_ORIGIN/u,
      );
    }
    expect(
      parseHostConfig({
        ...hostEnvironment,
        OPENSTEER_PORTAL_ORIGIN: "http://localhost:43100",
      }).portalOrigin,
    ).toEqual(new URL("http://localhost:43100"));
  });

  it("takes a Home's portal from Compose's mapping, which is empty on a Home with no account", () => {
    // deploy/home/compose.yaml: OPENSTEER_PORTAL_ORIGIN: ${OPENSTEER_HOME_PORTAL_ORIGIN:-}
    expect(parseHostConfig({ ...hostEnvironment, OPENSTEER_PORTAL_ORIGIN: "" }).portalOrigin).toBe(
      undefined,
    );
    expect(
      parseHostConfig({
        ...hostEnvironment,
        OPENSTEER_PORTAL_ORIGIN: "https://portal.example.test",
      }).portalOrigin,
    ).toEqual(new URL("https://portal.example.test"));
  });

  it("gives a networked Home the app host suffix it is told, and none when it is empty", () => {
    const networked = {
      ...networkedHostEnvironment,
      OPENSTEER_HOSTING_ENVIRONMENT_ID: createId("environment"),
    };
    for (const suffix of ["cc-1234.apps.example.net", "opensteer.example-apps.com"])
      expect(
        parseHostConfig({ ...networked, OPENSTEER_HOME_APP_HOST_SUFFIX: suffix }).appHostSuffix,
      ).toBe(suffix);
    expect(
      parseHostConfig({ ...networked, OPENSTEER_HOME_APP_HOST_SUFFIX: "" }).appHostSuffix,
    ).toBe(undefined);
    expect(parseHostConfig(networked).appHostSuffix).toBe(undefined);
    for (const suffix of [
      "https://apps.example.net",
      ".apps.example.net",
      "apps.example.net:443",
      "Apps.example.net",
      "localhost",
    ])
      expect(() =>
        parseHostConfig({ ...networked, OPENSTEER_HOME_APP_HOST_SUFFIX: suffix }),
      ).toThrow(/OPENSTEER_HOME_APP_HOST_SUFFIX/u);
    // Every name under the suffix is an app's: the Home's own address cannot be one of them, and
    // no app is a name under the Home's.
    for (const suffix of ["example.com", "opensteer.example.com", "apps.opensteer.example.com"])
      expect(() =>
        parseHostConfig({ ...networked, OPENSTEER_HOME_APP_HOST_SUFFIX: suffix }),
      ).toThrow(/Home's own address/u);
    // A Home on loopback keeps its apps at `<appkey>.localhost`.
    expect(() =>
      parseHostConfig({ ...hostEnvironment, OPENSTEER_HOME_APP_HOST_SUFFIX: "apps.example.net" }),
    ).toThrow(/Only a networked Home/u);
  });

  it("takes the plugin engine's old space a Cloud Computer's Home sized, and none when unset", () => {
    expect(
      parseHostConfig({ ...hostEnvironment, OPENSTEER_PLUGIN_ENGINE_OLD_SPACE_MB: "711" })
        .pluginEngineOldSpaceMb,
    ).toBe(711);
    expect(
      parseHostConfig({ ...hostEnvironment, OPENSTEER_PLUGIN_ENGINE_OLD_SPACE_MB: "" })
        .pluginEngineOldSpaceMb,
    ).toBe(undefined);
    expect(() =>
      parseHostConfig({ ...hostEnvironment, OPENSTEER_PLUGIN_ENGINE_OLD_SPACE_MB: "-1" }),
    ).toThrow(/OPENSTEER_PLUGIN_ENGINE_OLD_SPACE_MB/u);
  });

  it("takes a development plugin catalog only from this computer", () => {
    const url = "http://127.0.0.1:8080/index.json";
    expect(parseHostConfig(hostEnvironment).pluginCatalogUrl).toBeUndefined();
    expect(
      parseHostConfig({ ...hostEnvironment, OPENSTEER_PLUGIN_CATALOG_URL: url }).pluginCatalogUrl,
    ).toBe(url);
    for (const refused of ["https://catalog.example.com/index.json", "file:///tmp/index.json"])
      expect(() =>
        parseHostConfig({ ...hostEnvironment, OPENSTEER_PLUGIN_CATALOG_URL: refused }),
      ).toThrow(/OPENSTEER_PLUGIN_CATALOG_URL/u);
  });

  it("lets a Home shorten the Workspace payload retention period", () => {
    expect(parseHostConfig(hostEnvironment).workspacePayloadTtlDays).toBeUndefined();
    expect(
      parseHostConfig({ ...hostEnvironment, OPENSTEER_WORKSPACE_PAYLOAD_TTL_DAYS: "7" })
        .workspacePayloadTtlDays,
    ).toBe(7);
    for (const value of ["0", "1.5", "31"])
      expect(() =>
        parseHostConfig({ ...hostEnvironment, OPENSTEER_WORKSPACE_PAYLOAD_TTL_DAYS: value }),
      ).toThrow(/OPENSTEER_WORKSPACE_PAYLOAD_TTL_DAYS/u);
  });

  it("requires normalized HTTP origins for canonical identity", () => {
    for (const [name, value] of [
      ["OPENSTEER_CANONICAL_ORIGIN", "https://host.example/path"],
      ["OPENSTEER_CANONICAL_ORIGIN", "https://user:password@host.example"],
    ] as const) {
      expect(() => parseHostConfig({ ...hostEnvironment, [name]: value })).toThrow(/origin/i);
    }
  });
});

describe("Host exposure", () => {
  it("treats a loopback origin on a loopback listener as loopback-only", () => {
    for (const canonicalOrigin of [
      "http://localhost:43100",
      "http://127.0.0.1:4310",
      "http://127.5.5.5:4310",
      "http://[::1]:4310",
    ]) {
      expect(
        parseHostConfig({ ...hostEnvironment, OPENSTEER_CANONICAL_ORIGIN: canonicalOrigin })
          .exposure,
      ).toBe("loopback");
    }
  });

  it("treats a reachable origin as networked", () => {
    expect(
      deriveHostExposure({
        bindAddress: "0.0.0.0",
        canonicalOrigin: new URL("http://opensteer.example.com"),
      }),
    ).toBe("networked");
  });

  it("refuses loopback exposure when the listener accepts every interface", () => {
    // Declaring a loopback public origin must not relax a Host that anything on
    // the network can still reach directly.
    for (const bindAddress of ["0.0.0.0", "::", "0:0:0:0:0:0:0:0", "192.168.1.10"]) {
      expect(
        deriveHostExposure({
          bindAddress,
          canonicalOrigin: new URL("http://localhost:43100"),
        }),
      ).toBe("networked");
    }
  });

  it("treats a public origin behind a loopback listener as networked", () => {
    // The reverse-proxy placement: the listener is private, but the browser
    // reaches this Deployment at a public name, so nothing about it is
    // loopback-only.
    for (const bindAddress of ["127.0.0.1", "localhost", "::1", "0:0:0:0:0:0:0:1"]) {
      expect(
        parseHostConfig({
          ...networkedHostEnvironment,
          OPENSTEER_BIND_ADDRESS: bindAddress,
        }).exposure,
      ).toBe("networked");
    }
  });

  it("reads an expanded IPv6 loopback listener as loopback", () => {
    expect(
      parseHostConfig({ ...hostEnvironment, OPENSTEER_BIND_ADDRESS: "0:0:0:0:0:0:0:1" }).exposure,
    ).toBe("loopback");
  });
});

describe("Runner enrollment token delivery", () => {
  const runnerEnvironment = {
    OPENSTEER_HOST_URL: "http://127.0.0.1:4310",
  } as const;

  it("prefers an inherited file descriptor over the environment", async () => {
    const { mkdtemp, writeFile, open } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const directory = await mkdtemp(join(tmpdir(), "opensteer-fd-"));
    const path = join(directory, "token");
    const descriptorToken = "d".repeat(48);
    await writeFile(path, `${descriptorToken}\n`, "utf8");
    const handle = await open(path, "r");
    try {
      const config = parseRunnerConfig({
        ...runnerEnvironment,
        OPENSTEER_RUNNER_ENROLLMENT_TOKEN: "e".repeat(48),
        OPENSTEER_RUNNER_ENROLLMENT_TOKEN_FD: String(handle.fd),
      });
      expect(config.enrollmentToken).toBe(descriptorToken);
    } finally {
      await handle.close();
    }
  });

  it("reports an unreadable descriptor rather than starting unenrolled", () => {
    expect(() =>
      parseRunnerConfig({
        ...runnerEnvironment,
        OPENSTEER_RUNNER_ENROLLMENT_TOKEN_FD: "1024",
      }),
    ).toThrow(/could not be read/);
  });
});

it.each([undefined, "0", "1", "false", "true"])(
  "validates the default-off passkey flag %s",
  (value) => {
    expect(parseHostConfig({ ...localHostEnvironment, OPENSTEER_PASSKEYS: value }).passkeys).toBe(
      value === "1" || value === "true",
    );
  },
);
it("rejects a malformed passkey flag", () => {
  expect(() => parseHostConfig({ ...localHostEnvironment, OPENSTEER_PASSKEYS: "enabled" })).toThrow(
    "OPENSTEER_PASSKEYS",
  );
});

describe("networked Personal Home", () => {
  const setupCode = "home-setup-code".padEnd(40, "x");
  const home = {
    OPENSTEER_AUTH_SECRET: "identity-secret-that-is-at-least-thirty-two-bytes",
    OPENSTEER_DATABASE_URL: "postgres://localhost/opensteer",
    OPENSTEER_DEPLOYMENT_KIND: "personal",
    OPENSTEER_BIND_ADDRESS: "127.0.0.1",
    OPENSTEER_CANONICAL_ORIGIN: "https://home.example.com",
    OPENSTEER_HOSTING_ENVIRONMENT_ID: createId("environment"),
    OPENSTEER_AGENT_HOME: "/srv/opensteer/agent-home",
    OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN: setupCode,
  } as const;
  const production = {
    ...home,
    OPENSTEER_MODE: "production",
    OPENSTEER_HOST_PRIVATE_KEY_PATH: "/keys/host.key",
    OPENSTEER_HOST_PUBLIC_KEY_PATH: "/keys/host.pub",
    OPENSTEER_HOST_RELEASE_VERSION: "1.2.3",
    OPENSTEER_WEB_DISTRIBUTION_DIRECTORY: "/release/web",
    OPENSTEER_WEB_DISTRIBUTION_MANIFEST: "/release/web/opensteer-web.json",
  } as const;

  it("accepts a Home behind an HTTPS reverse proxy with an operator setup code", () => {
    const config = parseHostConfig(production);
    expect(config.deploymentShape).toEqual({ kind: "personal" });
    expect(config.exposure).toBe("networked");
    expect(config.identity.initialOwnerEnrollment).toEqual({
      lifetimeSeconds: 24 * 60 * 60,
      tokenDigest: digestSecret(setupCode),
    });
    expect(config.identity.localOwnerClaimToken).toBeUndefined();
    expect(config.identity.localPasswordEnabled).toBe(true);
    expect(config.identity.nativeOAuth?.clients).toEqual(opensteerHostNativeOAuthClients);
    expect(config.webDistribution?.directory).toBe("/release/web");
    expect(config.personal?.agentHome).toBe("/srv/opensteer/agent-home");
    expect(hostTrustedProxy(config)).toBe("loopback");
    expect(parseHostConfig({ ...home, OPENSTEER_BIND_ADDRESS: "0.0.0.0" }).exposure).toBe(
      "networked",
    );
  });

  it("takes the setup code as a digest or a file, as a team does", () => {
    const { OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN: _code, ...withoutCode } = home;
    const expected = { lifetimeSeconds: 24 * 60 * 60, tokenDigest: digestSecret(setupCode) };
    expect(
      parseHostConfig({
        ...withoutCode,
        OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN_DIGEST: digestSecret(setupCode),
      }).identity.initialOwnerEnrollment,
    ).toEqual(expected);
    const directory = mkdtempSync(join(tmpdir(), "opensteer-config-home-"));
    temporaryDirectories.push(directory);
    const codeFile = join(directory, "setup-code");
    writeFileSync(codeFile, `${setupCode}\n`, { mode: 0o600 });
    expect(
      parseHostConfig({ ...withoutCode, OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN_FILE: codeFile })
        .identity.initialOwnerEnrollment,
    ).toEqual(expected);
    // A claimed Home may drop its spent code; startup refuses an unclaimed one without it.
    expect(parseHostConfig(withoutCode).identity.initialOwnerEnrollment).toBeUndefined();
  });

  it("refuses each input a networked Home must not have or cannot run without", () => {
    expect(() =>
      parseHostConfig({ ...production, OPENSTEER_CANONICAL_ORIGIN: "http://home.example.com" }),
    ).toThrow(/OPENSTEER_CANONICAL_ORIGIN must use HTTPS in production/u);
    expect(() => parseHostConfig({ ...home, OPENSTEER_LOCAL_OWNER_CLAIM_TOKEN: token })).toThrow(
      /allowed only for an unmanaged loopback Personal Host/u,
    );
    expect(() => parseHostConfig({ ...home, OPENSTEER_SIGNUP_POLICY: "open" })).toThrow(
      /cannot allow open signup/u,
    );
    // A Mac's loopback Home has one owner too: nobody signs up to it.
    expect(() =>
      parseHostConfig({ ...localHostEnvironment, OPENSTEER_SIGNUP_POLICY: "open" }),
    ).toThrow(/cannot allow open signup/u);
    expect(() => parseHostConfig({ ...home, OPENSTEER_LOCAL_PASSWORD_ENABLED: "false" })).toThrow(
      /requires password sign-in to be claimed/u,
    );
    // Nothing would wire an OIDC provider for a Home on its own server: no way to claim it.
    expect(() =>
      parseHostConfig({
        ...home,
        OPENSTEER_LOCAL_PASSWORD_ENABLED: "false",
        OPENSTEER_OIDC_CONFIG_PATH: "/srv/opensteer/oidc.json",
      }),
    ).toThrow(/requires password sign-in to be claimed/u);
    expect(() =>
      parseHostConfig({ ...home, OPENSTEER_OIDC_CONFIG_PATH: "/srv/opensteer/oidc.json" }),
    ).toThrow(/does not support OIDC sign-in/u);
    // Development mode too: the native apps refuse a Home at plain HTTP.
    expect(() =>
      parseHostConfig({ ...home, OPENSTEER_CANONICAL_ORIGIN: "http://home.example.com" }),
    ).toThrow(/requires an https canonical origin/u);
    // Production takes these secrets from files only, never the process environment.
    expect(() =>
      parseHostConfig({
        ...production,
        OPENSTEER_INITIAL_MAIN_RUNNER_ENROLLMENT_TOKEN: "m".repeat(43),
      }),
    ).toThrow(/OPENSTEER_INITIAL_MAIN_RUNNER_ENROLLMENT_TOKEN must be delivered as .*_FILE/u);
    expect(() =>
      parseHostConfig({ ...production, OPENSTEER_MANAGED_HOME_OIDC_CLIENT_SECRET: "s".repeat(47) }),
    ).toThrow(/OPENSTEER_MANAGED_HOME_OIDC_CLIENT_SECRET must be delivered as .*_FILE/u);
    expect(() =>
      parseHostConfig({
        ...home,
        OPENSTEER_BIND_ADDRESS: "0.0.0.0",
        OPENSTEER_CANONICAL_ORIGIN: "http://localhost:4310",
      }),
    ).toThrow(/requires its public canonical origin/u);
    const {
      OPENSTEER_HOST_RELEASE_VERSION: _version,
      OPENSTEER_WEB_DISTRIBUTION_DIRECTORY: _directory,
      OPENSTEER_WEB_DISTRIBUTION_MANIFEST: _manifest,
      ...withoutWeb
    } = production;
    let missingDistribution: unknown;
    try {
      parseHostConfig(withoutWeb);
    } catch (error) {
      missingDistribution = error;
    }
    expect(missingDistribution).toMatchObject({
      code: "packaged-personal-web-distribution-required",
    });
  });

  it("enrolls its colocated Main Runner from an operator token, only on a networked Home", () => {
    const main = "main-runner-enrollment".padEnd(48, "m");
    expect(
      parseHostConfig({ ...home, OPENSTEER_INITIAL_MAIN_RUNNER_ENROLLMENT_TOKEN: main })
        .initialMainRunnerEnrollmentToken,
    ).toBe(main);
    const directory = mkdtempSync(join(tmpdir(), "opensteer-config-main-"));
    temporaryDirectories.push(directory);
    const mainFile = join(directory, "main");
    writeFileSync(mainFile, `${main}\n`, { mode: 0o600 });
    expect(
      parseHostConfig({ ...home, OPENSTEER_INITIAL_MAIN_RUNNER_ENROLLMENT_TOKEN_FILE: mainFile })
        .initialMainRunnerEnrollmentToken,
    ).toBe(main);
    expect(() =>
      parseHostConfig({ ...home, OPENSTEER_INITIAL_MAIN_RUNNER_ENROLLMENT_TOKEN: "short" }),
    ).toThrow();
    expect(() =>
      parseHostConfig({
        ...localHostEnvironment,
        OPENSTEER_DEPLOYMENT_KIND: "personal",
        OPENSTEER_INITIAL_MAIN_RUNNER_ENROLLMENT_TOKEN: main,
      }),
    ).toThrow(/only for a networked Personal Host/u);
  });

  it("lets the operator turn native OAuth off, and links a Personal Account", () => {
    expect(
      parseHostConfig({ ...home, OPENSTEER_NATIVE_OAUTH_ENABLED: "false" }).identity.nativeOAuth,
    ).toBeUndefined();
    expect(
      parseHostConfig({
        ...home,
        OPENSTEER_PERSONAL_ACCOUNT_ISSUER: "https://accounts.example.com",
      }).personalAccountIssuer,
    ).toEqual(new URL("https://accounts.example.com"));
    expect(
      parseHostConfig({
        ...localHostEnvironment,
        OPENSTEER_DEPLOYMENT_KIND: "personal",
        OPENSTEER_PERSONAL_ACCOUNT_ISSUER: "https://accounts.example.com",
      }).personalAccountIssuer,
    ).toEqual(new URL("https://accounts.example.com"));
  });

  it("sends a collector's reports over https only, with its bearer token when set (S2)", () => {
    expect(
      parseHostConfig({ ...home, OPENSTEER_PROBLEM_REPORTS_URL: "https://collector.example.com" })
        .problemReportsOrigin,
    ).toEqual(new URL("https://collector.example.com"));
    expect(
      parseHostConfig({ ...home, OPENSTEER_PROBLEM_REPORTS_URL: "http://127.0.0.1:9000" })
        .problemReportsOrigin,
    ).toEqual(new URL("http://127.0.0.1:9000"));
    expect(() =>
      parseHostConfig({ ...home, OPENSTEER_PROBLEM_REPORTS_URL: "http://collector.example.com" }),
    ).toThrow("must be https");
    for (const loopback of ["http://127.10.0.1:9000", "http://[::1]:9000"])
      expect(
        parseHostConfig({ ...home, OPENSTEER_PROBLEM_REPORTS_URL: loopback }).problemReportsOrigin,
      ).toEqual(new URL(loopback));
    // A name is what a resolver says it is: plain http only to a numeric loopback address.
    for (const name of ["http://localhost:9000", "http://collector.localhost:9000"])
      expect(() => parseHostConfig({ ...home, OPENSTEER_PROBLEM_REPORTS_URL: name })).toThrow(
        "must be https",
      );
    const token = "t".repeat(32);
    expect(
      parseHostConfig({
        ...home,
        OPENSTEER_PROBLEM_REPORTS_URL: "https://collector.example.com",
        OPENSTEER_PROBLEM_REPORTS_TOKEN: token,
      }).problemReportsToken,
    ).toBe(token);
    expect(() => parseHostConfig({ ...home, OPENSTEER_PROBLEM_REPORTS_TOKEN: "short" })).toThrow();
  });

  it("reads the machine status only where root's maintenance says it writes it (S1)", () => {
    expect(parseHostConfig(home).machineStatus).toBeUndefined();
    expect(
      parseHostConfig({ ...home, OPENSTEER_MACHINE_STATUS: "" }).machineStatus,
    ).toBeUndefined();
    expect(
      parseHostConfig({ ...home, OPENSTEER_MACHINE_STATUS: "root-maintenance" }).machineStatus,
    ).toBe("root-maintenance");
    expect(() => parseHostConfig({ ...home, OPENSTEER_MACHINE_STATUS: "yes" })).toThrow();
    // deploy/home is the one place that sets it.
    expect(
      readFileSync(new URL("../../../deploy/home/compose.yaml", import.meta.url), "utf8"),
    ).toContain("OPENSTEER_MACHINE_STATUS: root-maintenance");
  });

  it("boots a managed Home that is claimed and signed in to by its Account alone", () => {
    const managed = {
      ...home,
      OPENSTEER_LOCAL_PASSWORD_ENABLED: "false",
      OPENSTEER_MANAGED_HOME_ID: "cc_0192f4a1-1111-4000-8000-000000000001",
      OPENSTEER_MANAGED_HOME_GENERATION: "2",
      OPENSTEER_MANAGED_HOME_ACCOUNT_ORIGIN: "https://accounts.example.com",
      OPENSTEER_MANAGED_HOME_OIDC_CLIENT_ID: "occ_0192f4a1-1111-4000-8000-000000000001",
      OPENSTEER_MANAGED_HOME_OIDC_CLIENT_SECRET: `ocs_${"s".repeat(43)}`,
      OPENSTEER_PORTAL_ORIGIN: "https://portal.example.com",
    } as const;
    const config = parseHostConfig(managed);
    expect(config.identity.nativeOAuth).toBeUndefined();
    expect(config.managedHome).toEqual({
      accountOrigin: new URL("https://accounts.example.com"),
      cloudComputerId: "cc_0192f4a1-1111-4000-8000-000000000001",
      generation: 2,
      oidc: {
        clientId: "occ_0192f4a1-1111-4000-8000-000000000001",
        clientSecret: `ocs_${"s".repeat(43)}`,
      },
    });

    const primary = {
      ...managed,
      OPENSTEER_MANAGED_HOME_PERSONAL_LINUX: "true",
    };
    expect(parseHostConfig(primary).managedHome?.personalLinux).toBe(true);
    expect(
      parseHostConfig({ ...primary, OPENSTEER_MANAGED_HOME_BROWSER_POOL: "true" }).managedHome
        ?.personalLinux,
    ).toBe(true);
    expect(() =>
      parseHostConfig({
        ...primary,
        OPENSTEER_INITIAL_MAIN_RUNNER_ENROLLMENT_TOKEN: "m".repeat(43),
      }),
    ).toThrow();
    expect(() =>
      parseHostConfig({ ...home, OPENSTEER_MANAGED_HOME_PERSONAL_LINUX: "true" }),
    ).toThrow();
    expect(config.mainComputer).toBe("cloud-computer");

    // The browser beside it enrolls with a token of its own, from a file, on no other Home.
    const browserToken = "own-browser-enrollment".padEnd(48, "b");
    expect(config).not.toHaveProperty("initialBrowserRunnerEnrollmentToken");
    const own = { OPENSTEER_INITIAL_BROWSER_RUNNER_ENROLLMENT_TOKEN: browserToken };
    expect(parseHostConfig({ ...primary, ...own }).initialBrowserRunnerEnrollmentToken).toBe(
      browserToken,
    );
    expect(() => parseHostConfig({ ...home, ...own })).toThrow(/only for a Cloud Computer's Home/u);
    expect(() => parseHostConfig({ ...primary, ...own, OPENSTEER_MODE: "production" })).toThrow(
      /OPENSTEER_INITIAL_BROWSER_RUNNER_ENROLLMENT_TOKEN must be delivered as .*_FILE/u,
    );

    // It links to the Account that booted it, for push and the hosted OAuth broker.
    expect(config.personalAccountIssuer).toEqual(new URL("https://accounts.example.com"));
    const directory = mkdtempSync(join(tmpdir(), "opensteer-config-managed-"));
    temporaryDirectories.push(directory);
    const secretFile = join(directory, "oidc");
    writeFileSync(secretFile, `ocs_${"s".repeat(43)}\n`, { mode: 0o600 });
    const { OPENSTEER_MANAGED_HOME_OIDC_CLIENT_SECRET: _secret, ...withoutSecret } = managed;
    expect(
      parseHostConfig({
        ...withoutSecret,
        OPENSTEER_MANAGED_HOME_OIDC_CLIENT_SECRET_FILE: secretFile,
      }).managedHome?.oidc.clientSecret,
    ).toBe(`ocs_${"s".repeat(43)}`);
    // A bring-your-own Home's empty secret file is no managed Home at all.
    const empty = join(directory, "empty");
    writeFileSync(empty, "", { mode: 0o600 });
    expect(
      parseHostConfig({ ...home, OPENSTEER_MANAGED_HOME_OIDC_CLIENT_SECRET_FILE: empty })
        .managedHome,
    ).toBeUndefined();

    expect(() => parseHostConfig({ ...withoutSecret })).toThrow(/must be configured together/u);
    expect(() => parseHostConfig({ ...managed, OPENSTEER_PORTAL_ORIGIN: "" })).toThrow(
      /OPENSTEER_PORTAL_ORIGIN/u,
    );
    expect(() => parseHostConfig({ ...managed, OPENSTEER_LOCAL_PASSWORD_ENABLED: "true" })).toThrow(
      /Opensteer Account only/u,
    );
    expect(() =>
      parseHostConfig({
        ...managed,
        OPENSTEER_PERSONAL_ACCOUNT_ISSUER: "https://other-accounts.example.com",
      }),
    ).toThrow(/Account it was booted by/u);
    expect(() =>
      parseHostConfig({
        ...localHostEnvironment,
        ...managed,
        OPENSTEER_BIND_ADDRESS: "127.0.0.1",
        OPENSTEER_CANONICAL_ORIGIN: "http://127.0.0.1:4310",
        OPENSTEER_LOCAL_OWNER_CLAIM_TOKEN: token,
        OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN: "",
      }),
    ).toThrow(/networked Personal Host/u);
  });

  it("believes forwarding headers from one configured proxy, defaulting by exposure", () => {
    expect(hostTrustedProxy(parseHostConfig({ ...home, OPENSTEER_TRUSTED_PROXY: "none" }))).toBe(
      "none",
    );
    expect(
      hostTrustedProxy(
        parseHostConfig({ ...home, OPENSTEER_TRUSTED_PROXY: "loopback-cloudflared" }),
      ),
    ).toBe("loopback-cloudflared");
    expect(() => parseHostConfig({ ...home, OPENSTEER_TRUSTED_PROXY: "anyone" })).toThrow();
    expect(
      hostTrustedProxy(
        parseHostConfig({ ...localHostEnvironment, OPENSTEER_DEPLOYMENT_KIND: "personal" }),
      ),
    ).toBe("loopback-cloudflared");
  });

  it("keeps the colocated Main Runner on loopback and lets other computers use HTTPS", () => {
    const runner = {
      OPENSTEER_DEPLOYMENT_KIND: "personal",
      OPENSTEER_MODE: "production",
      OPENSTEER_NODE_EXECUTABLE: "/usr/bin/node",
    } as const;
    expect(
      parseRunnerConfig({ ...runner, OPENSTEER_HOST_URL: "http://127.0.0.1:4310" }).hostUrl,
    ).toEqual(new URL("http://127.0.0.1:4310"));
    expect(() =>
      parseRunnerConfig({ ...runner, OPENSTEER_HOST_URL: "https://home.example.com" }),
    ).toThrow(/requires a loopback OPENSTEER_HOST_URL/u);
    expect(
      parseRunnerConfig({
        ...runner,
        OPENSTEER_HOST_URL: "https://home.example.com",
        OPENSTEER_RUNNER_KIND: "local",
        OPENSTEER_RUNNER_MODULES: "browser",
      }).hostUrl,
    ).toEqual(new URL("https://home.example.com"));
  });
});
