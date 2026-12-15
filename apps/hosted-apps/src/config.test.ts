import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseHostedAppsConfig } from "./config.js";

const publisher = {
  NODE_ENV: "production",
  HOSTED_APPS_ROLE: "publisher",
  HOSTED_APPS_DATABASE_URL: "postgres://db.test/apps",
  HOSTED_APPS_DOMAIN: "apps.test",
  HOSTED_APPS_PUBLISH_HOST: "publish.apps.test",
  HOSTED_APPS_EDGE_SECRET_KEY: "a".repeat(43),
  HOSTED_APPS_ENV_SECRET_KEY: "b".repeat(43),
  HOSTED_APPS_ACCOUNT_ISSUER: "https://account.test",
  HOSTED_APPS_R2_ENDPOINT: "https://storage.test",
  HOSTED_APPS_R2_STATIC_BUCKET: "static",
  HOSTED_APPS_R2_ARCHIVE_BUCKET: "archives",
  HOSTED_APPS_R2_ACCESS_KEY_ID: "test",
  HOSTED_APPS_R2_SECRET_ACCESS_KEY: "test",
  HOSTED_APPS_FLY_API_TOKEN: "test",
  HOSTED_APPS_FLY_ORG: "test",
  HOSTED_APPS_BUILDKIT_HOST: "tcp://opensteer-apps-buildkit.flycast:1234",
};
const testCertPem =
  "-----BEGIN CERTIFICATE-----\nMIIBYjCCAQigAwIBAgIUGh0gpb76JvtxkSNwu4RDLGrDIvQwCgYIKoZIzj0EAwIw\nFzEVMBMGA1UEAwwMYnVpbGRlci50ZXN0MB4XDTI2MTIxNTIwMTY1NFoXDTM2MTIx\nMjIwMTY1NFowFzEVMBMGA1UEAwwMYnVpbGRlci50ZXN0MFkwEwYHKoZIzj0CAQYI\nKoZIzj0DAQcDQgAEEfvrKU3ZnuNBZ4e6ffHqtK3ZW3v99HOvnmJbENUG80qVhO+/\nKXBU1jTUeI4sTxnUIa0RvdjY2s7rwhYYkkmJmKMyMDAwHQYDVR0OBBYEFCq3lxB7\nHE3rkd26thUI0lMP2YaYMA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDSAAw\nRQIgT5+/xon9QFRd1VmxN5aE9tn9uo46aLpTMW4QueDdtMsCIQDjX52Gng2Of2vn\nahzBTzoGLEvyW3rLvm+8owdL81CMQA==\n-----END CERTIFICATE-----";
const testKeyPem =
  "-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgVcfc/z3Vfw2VTjSS\ngyCEWamoEt22/Q3Nt9Zky8Vd50+hRANCAAQR++spTdme40Fnh7p98eq0rdlbe/30\nc6+eYlsQ1QbzSpWE778pcFTWNNR4jixPGdQhrRG92NjazuvCFhiSSYmY\n-----END PRIVATE KEY-----";
const credentials = {
  HOSTED_APPS_BUILDKIT_TLS_CA_CERT: testCertPem,
  HOSTED_APPS_BUILDKIT_TLS_CERT: testCertPem,
  HOSTED_APPS_BUILDKIT_TLS_KEY: testKeyPem,
};

describe("BuildKit transport", () => {
  it("keeps private TCP available when TLS is omitted", () => {
    expect(parseHostedAppsConfig(publisher).buildkitTls).toBeUndefined();
  });

  it("accepts all three PEMs with or without a server name", () => {
    const tls = { caCert: testCertPem, cert: testCertPem, key: testKeyPem };
    expect(parseHostedAppsConfig({ ...publisher, ...credentials }).buildkitTls).toEqual(tls);
    const config = parseHostedAppsConfig({
      ...publisher,
      ...credentials,
      HOSTED_APPS_BUILDKIT_TLS_SERVER_NAME: "builder.test",
    });
    expect(config.buildkitTls).toEqual({ ...tls, serverName: "builder.test" });
  });

  it.each(Object.keys(credentials))("rejects TLS without %s", (name) => {
    expect(() =>
      parseHostedAppsConfig({ ...publisher, ...credentials, [name]: undefined }),
    ).toThrow(/BuildKit TLS/);
    expect(() => parseHostedAppsConfig({ ...publisher, ...credentials, [name]: " " })).toThrow();
  });

  it("rejects malformed PEM material and invalid TCP endpoints at startup", () => {
    expect(() =>
      parseHostedAppsConfig({
        ...publisher,
        ...credentials,
        HOSTED_APPS_BUILDKIT_TLS_CA_CERT: "not-a-cert",
      }),
    ).toThrow(/PEM/);
    expect(() =>
      parseHostedAppsConfig({
        ...publisher,
        ...credentials,
        HOSTED_APPS_BUILDKIT_TLS_KEY: "not-a-key",
      }),
    ).toThrow(/PEM/);
    expect(() =>
      parseHostedAppsConfig({
        ...publisher,
        ...credentials,
        HOSTED_APPS_BUILDKIT_HOST: "tcp://missing-port",
      }),
    ).toThrow(/tcp:\/\/host:port/);
    for (const invalidHost of [
      "tcp://builder.test:0",
      "tcp://builder.test:1234/extra",
      "tcp://builder.test:1234?x=1",
      "tcp://builder.test:1234#frag",
      "tcp://user:pass@builder.test:1234",
    ]) {
      expect(() =>
        parseHostedAppsConfig({
          ...publisher,
          ...credentials,
          HOSTED_APPS_BUILDKIT_HOST: invalidHost,
        }),
      ).toThrow(/tcp:\/\/host:port/);
    }
    const unrelatedKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    expect(() =>
      parseHostedAppsConfig({
        ...publisher,
        ...credentials,
        HOSTED_APPS_BUILDKIT_TLS_KEY: unrelatedKey,
      }),
    ).toThrow(/does not match/);
  });

  it("rejects a server name alone and TLS without a TCP endpoint", () => {
    expect(() =>
      parseHostedAppsConfig({
        ...publisher,
        HOSTED_APPS_BUILDKIT_TLS_SERVER_NAME: "builder.test",
      }),
    ).toThrow(/BuildKit TLS/);
    expect(() =>
      parseHostedAppsConfig({
        ...publisher,
        ...credentials,
        HOSTED_APPS_BUILDKIT_HOST: "unix:///run/buildkit.sock",
      }),
    ).toThrow(/BuildKit TLS/);
  });
});
