import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { arch, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { opensteerNativeClients } from "@opensteer/core";
import { afterAll } from "vitest";
import { describe, expect, it } from "vitest";
import {
  desktopApplicationName,
  desktopDataDirectory,
  readDesktopConfiguration,
  readEmbeddedDesktopRelease,
  type DesktopMode,
} from "./config.js";

const appDataDirectory = "/tmp/opensteer-desktop-app-data";
const resourcesDirectory = packagedResources();
afterAll(() => rmSync(resourcesDirectory, { force: true, recursive: true }));

describe("desktop configuration", () => {
  it("ships only builds the Host and Account registries know", () => {
    // Every Host registers exactly `opensteerNativeClients`, so a manifest
    // that names any other identity is a build no Deployment would admit.
    for (const manifest of ["./releases/desktop-release.json"]) {
      const release = readEmbeddedDesktopRelease(fileURLToPath(new URL(manifest, import.meta.url)));
      const registered = opensteerNativeClients.find(
        (client) => client.clientId === release.oauth.clientId,
      );
      expect(registered, manifest).toBeDefined();
      expect({
        accountCallback: release.oauth.accountCallback,
        applicationId: release.application.id,
        hostCallback: release.oauth.hostCallback,
        name: release.application.name,
      }).toEqual({
        accountCallback: registered!.accountCallback,
        applicationId: registered!.applicationId,
        hostCallback: registered!.hostCallback,
        name: registered!.name,
      });
    }
  });

  it("ships one Account and portal policy while development and tests stay opt-in", () => {
    const releaseManifestPath = fileURLToPath(
      new URL("./releases/desktop-release.json", import.meta.url),
    );
    const config = readDesktopConfiguration({
      appDataDirectory,
      defaultMode: "production",
      environment: baseEnvironment(),
      packaged: true,
      releaseManifestPath,
      resourcesDirectory,
    }).config;
    expect(config.accountUrl?.origin).toBe("https://accounts.opensteer.com");
    expect(config.portalUrl?.origin).toBe("https://app.opensteer.com");
    for (const defaultMode of ["development", "test"] as const) {
      const local = readDesktopConfiguration({
        appDataDirectory,
        defaultMode,
        environment: baseEnvironment(),
        packaged: false,
      }).config;
      expect(local.accountUrl).toBeNull();
      expect(local.portalUrl).toBeNull();
    }
  });

  it("binds every signed OAuth callback scheme to the build's own application id", () => {
    for (const manifest of ["./releases/desktop-release.json"]) {
      const release = readEmbeddedDesktopRelease(fileURLToPath(new URL(manifest, import.meta.url)));
      expect(new URL(release.oauth.accountCallback).protocol).toBe(`${release.application.id}:`);
      expect(new URL(release.oauth.hostCallback).protocol).toBe(`${release.application.id}:`);
    }

    const squatted = mkdtempSync(join(tmpdir(), "opensteer-desktop-squatted-"));
    try {
      const manifestPath = join(squatted, "release.json");
      writeFileSync(
        manifestPath,
        JSON.stringify({
          accountUrl: "https://accounts.opensteer.com",
          portalUrl: "https://app.opensteer.com",
          application: { id: "com.opensteer.opensteer", name: "Opensteer" },
          oauth: {
            // A private-use scheme that is not this build's application id:
            // any other installed app could register it.
            accountCallback: "opensteer:/oauth/account-callback",
            clientId: "opensteer-desktop",
            hostCallback: "opensteer:/oauth/host-callback",
          },
          schemaVersion: 7,
        }),
      );
      expect(() => readEmbeddedDesktopRelease(manifestPath)).toThrow(/application id/u);
    } finally {
      rmSync(squatted, { force: true, recursive: true });
    }
  });

  it("uses separate mode directories and consumes the enrollment token once", () => {
    const durableProductName = "Opensteer";
    expect(desktopApplicationName(true, "Opensteer")).toBe(durableProductName);
    expect(desktopApplicationName(false, "Opensteer")).toBe(`${durableProductName} Development`);
    expect(desktopApplicationName(false, "Opensteer", "test")).toBe("Opensteer Test");
    expect(desktopDataDirectory(undefined, appDataDirectory, "production")).toBe(
      `${appDataDirectory}/${durableProductName}`,
    );
    expect(desktopDataDirectory(undefined, appDataDirectory, "development")).toBe(
      `${appDataDirectory}/${durableProductName} Development`,
    );
    expect(desktopDataDirectory(undefined, appDataDirectory, "test")).toBe(
      `${appDataDirectory}/${durableProductName} Test`,
    );
    const environment = baseEnvironment();
    const loaded = readDesktopConfiguration({
      appDataDirectory,
      defaultMode: "production",
      environment,
      packaged: true,
      releaseManifestPath: packagedDesktopManifest(resourcesDirectory),
      resourcesDirectory,
    });
    expect(loaded.config.browser).toBeNull();
    expect(loaded.config.hostUrl).toBeNull();
    expect(loaded.config.accountUrl?.href).toBe("https://accounts.example.test/");
    expect(loaded.config.dataDirectory).toBe(`${appDataDirectory}/${durableProductName}`);
  });

  it("requires secure production origins and permits only loopback HTTP outside production", () => {
    expect(() => read("development", "http://opensteer.example.test")).toThrow(/HTTPS/);
    const sourceBuild = read("development", "http://127.0.0.1:4310");
    expect(sourceBuild.config.hostUrl?.href).toBe("http://127.0.0.1:4310/");
    expect(sourceBuild.config.accountUrl).toBeNull();
    expect(() =>
      readDesktopConfiguration({
        appDataDirectory,
        defaultMode: "development",
        environment: baseEnvironment({
          OPENSTEER_DESKTOP_ACCOUNT_URL: "http://accounts.internal:4142",
          OPENSTEER_DESKTOP_HOST_URL: "http://127.0.0.1:4310",
        }),
        packaged: false,
      }),
    ).toThrow(/HTTPS/u);
    expect(() => read("development", "https://user@opensteer.example.test")).toThrow(
      /uncredentialed origin/,
    );
    expect(() => read("development", "https://opensteer.example.test/path")).toThrow(
      /without a path/,
    );
  });

  it("pins a packaged app to its signed Account origin and refuses Host overrides", () => {
    expect(() =>
      readDesktopConfiguration({
        appDataDirectory,
        defaultMode: "production",
        environment: baseEnvironment({
          OPENSTEER_DESKTOP_HOST_URL: "https://attacker.example.test",
        }),
        packaged: true,
        releaseManifestPath: packagedDesktopManifest(resourcesDirectory),
        resourcesDirectory,
      }),
    ).toThrow(/cannot be overridden/);
    expect(() =>
      readDesktopConfiguration({
        appDataDirectory,
        defaultMode: "production",
        environment: baseEnvironment({
          OPENSTEER_DESKTOP_ACCOUNT_URL: "https://attacker.example.test",
        }),
        packaged: true,
        releaseManifestPath: packagedDesktopManifest(resourcesDirectory),
        resourcesDirectory,
      }),
    ).toThrow(/cannot be overridden/);
    const insecureResources = packagedResources("http://accounts.example.test");
    try {
      expect(() =>
        readDesktopConfiguration({
          appDataDirectory,
          defaultMode: "production",
          environment: baseEnvironment(),
          packaged: true,
          releaseManifestPath: packagedDesktopManifest(insecureResources),
          resourcesDirectory: insecureResources,
        }),
      ).toThrow(/HTTPS/);
    } finally {
      rmSync(insecureResources, { force: true, recursive: true });
    }
    const hostPinnedResources = packagedResources();
    try {
      chmodSync(join(hostPinnedResources, "desktop", "release.json"), 0o600);
      writeFileSync(
        join(hostPinnedResources, "desktop", "release.json"),
        JSON.stringify({
          accountUrl: "https://accounts.example.test",
          hostUrl: "https://legacy-host.example.test",
          schemaVersion: 2,
        }),
      );
      expect(() =>
        readDesktopConfiguration({
          appDataDirectory,
          defaultMode: "production",
          environment: baseEnvironment(),
          packaged: true,
          releaseManifestPath: packagedDesktopManifest(hostPinnedResources),
          resourcesDirectory: hostPinnedResources,
        }),
      ).toThrow();
    } finally {
      rmSync(hostPinnedResources, { force: true, recursive: true });
    }
  });

  it("hands on the authorities someone added for Node, as an absolute path, and none otherwise", () => {
    const read = (environment: NodeJS.ProcessEnv) =>
      readDesktopConfiguration({
        appDataDirectory,
        defaultMode: "development",
        environment,
        packaged: false,
        resourcesDirectory,
      });
    expect(read({}).config.extraCertificateAuthorities).toBeNull();
    expect(
      read({ NODE_EXTRA_CA_CERTS: "/etc/company/roots.pem" }).config.extraCertificateAuthorities,
    ).toBe("/etc/company/roots.pem");
    // A value the app will not pass on is Node's, not a reason to refuse to open: ignored, said once.
    const relative = read({ NODE_EXTRA_CA_CERTS: "roots.pem" });
    expect(relative.config.extraCertificateAuthorities).toBeNull();
    expect(relative.ignored).toEqual([
      {
        name: "NODE_EXTRA_CA_CERTS",
        reason: "not an absolute path, so not passed to Opensteer on this Mac",
      },
    ]);
    expect(read({}).ignored).toEqual([]);
  });

  // A released app takes no certificate authority from its environment: any process of the same
  // person can `launchctl setenv` it, and its Home would then trust that authority for every
  // outbound call. Ignored, and said once; development and the first-run journey keep it.
  it("ignores the authorities added for Node in a released app, and says so", () => {
    const loaded = readDesktopConfiguration({
      appDataDirectory,
      defaultMode: "production",
      environment: baseEnvironment({ NODE_EXTRA_CA_CERTS: "/etc/company/roots.pem" }),
      packaged: true,
      releaseManifestPath: packagedDesktopManifest(resourcesDirectory),
      resourcesDirectory,
    });
    expect(loaded.config.extraCertificateAuthorities).toBeNull();
    expect(loaded.ignored).toEqual([
      {
        name: "NODE_EXTRA_CA_CERTS",
        reason: "a released app takes no certificate authority from its environment",
      },
    ]);
  });

  // The first-run journey's stand-in account service: its one key, accepted by the session that
  // talks to the account service, in a development launch only.
  it("pins the account service's key in a development launch, and never in a released app", () => {
    const key = `${"A".repeat(43)}=`;
    const development = readDesktopConfiguration({
      appDataDirectory,
      defaultMode: "development",
      environment: {
        OPENSTEER_DESKTOP_ACCOUNT_CERTIFICATE_KEY: key,
        OPENSTEER_DESKTOP_ACCOUNT_URL: "https://account.first-run.opensteer.example:45213",
      },
      packaged: false,
      resourcesDirectory,
    });
    expect(development.config.accountCertificateKey).toBe(key);
    expect(() =>
      readDesktopConfiguration({
        appDataDirectory,
        defaultMode: "development",
        environment: {
          OPENSTEER_DESKTOP_ACCOUNT_CERTIFICATE_KEY: "not a key",
          OPENSTEER_DESKTOP_ACCOUNT_URL: "https://account.first-run.opensteer.example:45213",
        },
        packaged: false,
        resourcesDirectory,
      }),
    ).toThrow(/OPENSTEER_DESKTOP_ACCOUNT_CERTIFICATE_KEY/u);
    const released = readDesktopConfiguration({
      appDataDirectory,
      defaultMode: "production",
      environment: baseEnvironment({ OPENSTEER_DESKTOP_ACCOUNT_CERTIFICATE_KEY: key }),
      packaged: true,
      releaseManifestPath: packagedDesktopManifest(resourcesDirectory),
      resourcesDirectory,
    });
    expect(released.config.accountCertificateKey).toBeNull();
    expect(released.ignored).toEqual([
      {
        name: "OPENSTEER_DESKTOP_ACCOUNT_CERTIFICATE_KEY",
        reason: "a released app takes no certificate trust from its environment",
      },
    ]);
  });

  it("rejects non-production mode in a packaged app", () => {
    expect(() =>
      readDesktopConfiguration({
        appDataDirectory,
        defaultMode: "production",
        environment: baseEnvironment({ OPENSTEER_DESKTOP_MODE: "development" }),
        packaged: true,
        releaseManifestPath: packagedDesktopManifest(resourcesDirectory),
        resourcesDirectory,
      }),
    ).toThrow(/packaged desktop app/);
  });

  it("uses the packaged portal and accepts explicit development overrides", () => {
    const portalResources = packagedResources(
      "https://accounts.example.test",
      "https://app.opensteer.test",
    );
    try {
      expect(
        readDesktopConfiguration({
          appDataDirectory,
          defaultMode: "production",
          environment: baseEnvironment(),
          packaged: true,
          releaseManifestPath: packagedDesktopManifest(portalResources),
          resourcesDirectory: portalResources,
        }).config.portalUrl?.href,
      ).toBe("https://app.opensteer.test/");
      expect(() =>
        readDesktopConfiguration({
          appDataDirectory,
          defaultMode: "production",
          environment: baseEnvironment({
            OPENSTEER_DESKTOP_PORTAL_URL: "https://attacker.example.test",
          }),
          packaged: true,
          releaseManifestPath: packagedDesktopManifest(portalResources),
          resourcesDirectory: portalResources,
        }),
      ).toThrow(/cannot be overridden/u);
    } finally {
      rmSync(portalResources, { force: true, recursive: true });
    }

    expect(
      readDesktopConfiguration({
        appDataDirectory,
        defaultMode: "production",
        environment: baseEnvironment(),
        packaged: true,
        releaseManifestPath: packagedDesktopManifest(resourcesDirectory),
        resourcesDirectory,
      }).config.portalUrl?.origin,
    ).toBe("https://app.example.test");
    expect(
      readDesktopConfiguration({
        appDataDirectory,
        defaultMode: "development",
        environment: baseEnvironment({
          OPENSTEER_DESKTOP_PORTAL_URL: "https://app.opensteer.test",
        }),
        packaged: false,
      }).config.portalUrl?.href,
    ).toBe("https://app.opensteer.test/");
    expect(() =>
      readDesktopConfiguration({
        appDataDirectory,
        defaultMode: "development",
        environment: baseEnvironment({
          OPENSTEER_DESKTOP_PORTAL_URL: "https://app.opensteer.test/portal",
        }),
        packaged: false,
      }),
    ).toThrow(/without a path/u);
  });

  it("configures the bundled Electron browser without persisting bridge secrets", () => {
    const environment = baseEnvironment({ OPENSTEER_DESKTOP_BROWSER_ENABLED: undefined });
    const loaded = readDesktopConfiguration({
      appDataDirectory,
      defaultMode: "production",
      environment,
      packaged: true,
      releaseManifestPath: packagedDesktopManifest(resourcesDirectory),
      resourcesDirectory,
    });
    expect(loaded.config.browser).toMatchObject({
      profileRoot: expect.stringContaining("browser-profiles"),
      runtimeId: "desktop-browser",
    });
    expect(environment.OPENSTEER_BROWSER_DEVICE_BRIDGE_TOKEN).toBeUndefined();
    expect(environment.OPENSTEER_DEVICE_BROWSER_RUNTIME_TOKEN).toBeUndefined();
  });
});

function read(mode: DesktopMode, hostUrl: string) {
  return readDesktopConfiguration({
    appDataDirectory,
    defaultMode: mode,
    environment: baseEnvironment({ OPENSTEER_DESKTOP_HOST_URL: hostUrl }),
    packaged: false,
  });
}

function packagedResources(
  accountUrl = "https://accounts.example.test",
  portalUrl: string = "https://app.example.test",
): string {
  const directory = mkdtempSync(join(tmpdir(), "opensteer-desktop-resources-"));
  const desktop = join(directory, "desktop");
  mkdirSync(desktop, { mode: 0o700 });
  writeFileSync(
    join(desktop, "release.json"),
    JSON.stringify({
      accountUrl,
      application: {
        id: "com.opensteer.opensteer",
        name: "Opensteer",
      },
      oauth: {
        accountCallback: "com.opensteer.opensteer:/oauth/account-callback",
        clientId: "opensteer-desktop",
        hostCallback: "com.opensteer.opensteer:/oauth/host-callback",
      },
      ...(portalUrl ? { portalUrl } : {}),
      schemaVersion: 7,
    }),
    { mode: 0o444 },
  );
  const runner = join(directory, "runner");
  mkdirSync(runner, { mode: 0o700 });
  const helper = "test-native-filesystem-helper";
  writeFileSync(join(runner, "opensteer-native-fs"), helper, { mode: 0o555 });
  writeFileSync(
    join(runner, "release.json"),
    JSON.stringify({
      architecture: arch() === "x64" ? "amd64" : arch(),
      binarySha256: createHash("sha256").update(helper).digest("hex"),
      operatingSystem: platform(),
      schemaVersion: 1,
    }),
    { mode: 0o444 },
  );
  return directory;
}

function packagedDesktopManifest(resourcesDirectoryValue: string): string {
  return join(resourcesDirectoryValue, "desktop", "release.json");
}

function baseEnvironment(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    OPENSTEER_DESKTOP_BROWSER_ENABLED: "false",
    ...overrides,
  };
}

it.each([false, true])("passes the passkey preference to the Personal Host (%s)", (enabled) => {
  const config = readDesktopConfiguration({
    appDataDirectory,
    defaultMode: "production",
    packaged: true,
    releaseManifestPath: packagedDesktopManifest(resourcesDirectory),
    resourcesDirectory,
    environment: { OPENSTEER_PASSKEYS: enabled ? "1" : "0" },
  }).config;
  expect(config.personal.passkeys).toBe(enabled);
});
