import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertCertificateMatchesPrivateKey,
  assertMobileIosFingerprintComplete,
  normalizeCertificateFile,
  parseMobileIosFingerprint,
  readArchiveRuntimeVersion,
  resolveIosUpdatesSettings,
  validateCodeSigningCertificatePem,
  validateUpdatesPrivateKeyFile,
  verifyPreparedIosUpdatesConfig,
} from "../scripts/mobile-ios-ota.ts";
import {
  buildEasUpdateArgs,
  iosUpdateEnv,
  parsePublishArgs,
  verifyPublishedEasUpdateJson,
} from "../scripts/publish-ios-update.ts";

const mobileRoot = path.resolve(import.meta.dirname, "../apps/mobile");
const projectId = "11111111-1111-4111-8111-111111111111";
const sampleHash = "a".repeat(40);

const requireFromMobile = createRequire(path.join(mobileRoot, "package.json"));
const plist = requireFromMobile("@expo/plist").default as {
  build(obj: Record<string, unknown>): string;
};

function createTestCertPair(
  dir: string,
  options: { readonly codeSigning: boolean; readonly days?: number } = { codeSigning: true },
): { readonly certPath: string; readonly keyPath: string; readonly certPem: string } {
  const keyPath = path.join(dir, `key-${Math.random().toString(36).slice(2)}.pem`);
  const certPath = path.join(dir, `cert-${Math.random().toString(36).slice(2)}.pem`);
  const args = [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-days",
    String(options.days ?? 1),
    "-nodes",
    "-subj",
    "/CN=opensteer-test",
    ...(options.codeSigning
      ? ["-addext", "keyUsage=digitalSignature", "-addext", "extendedKeyUsage=codeSigning"]
      : []),
  ];
  execFileSync("openssl", args, { stdio: "ignore" });
  return { certPath, keyPath, certPem: readFileSync(certPath, "utf8") };
}

function validCompleteSources() {
  return [
    { type: "dir", filePath: "modules/dictation/ios", reasons: ["expoAutolinkingIos"], hash: "1" },
    {
      type: "dir",
      filePath: "modules/iphone-apps/ios",
      reasons: ["expoAutolinkingIos"],
      hash: "2",
    },
    {
      type: "dir",
      filePath: "modules/notification-preview/ios",
      reasons: ["expoAutolinkingIos"],
      hash: "3",
    },
    {
      type: "dir",
      filePath: "modules/phone-browser/ios",
      reasons: ["expoAutolinkingIos"],
      hash: "4",
    },
    {
      type: "dir",
      filePath: "modules/phone-display/ios",
      reasons: ["expoAutolinkingIos"],
      hash: "5",
    },
    {
      type: "dir",
      filePath: "../../node_modules/.pnpm/expo-updates@58.0.23/node_modules/expo-updates/ios",
      reasons: ["expoAutolinkingIos"],
      hash: "6",
    },
    {
      type: "dir",
      filePath: "../../packages/apple-data",
      reasons: ["rncoreAutolinkingIos"],
      hash: "7",
    },
    {
      type: "dir",
      filePath: "../../packages/mobile-selectable-text",
      reasons: ["rncoreAutolinkingIos"],
      hash: "8",
    },
    {
      type: "dir",
      filePath: "../../packages/apple-dictation/Sources",
      reasons: ["OpensteerDictation"],
      hash: "9",
    },
    {
      type: "file",
      filePath: "../../packages/apple-dictation/OpensteerDictation.podspec",
      reasons: ["OpensteerDictation"],
      hash: "10",
    },
    {
      type: "file",
      filePath: "src/phone-browser/agent-helper/build.mjs",
      reasons: ["PhoneBrowserAgentHelper"],
      hash: "11",
    },
    {
      type: "file",
      filePath: "src/phone-browser/agent-helper/entry.ts",
      reasons: ["PhoneBrowserAgentHelper"],
      hash: "12",
    },
    {
      type: "file",
      filePath: "src/phone-browser/agent-helper/helper.ts",
      reasons: ["PhoneBrowserAgentHelper"],
      hash: "13",
    },
    {
      type: "contents",
      id: "enriched-markdown",
      reasons: ["nativeMarkdownConfiguration"],
      hash: "14",
    },
    { type: "contents", id: "expoConfig", reasons: ["expoConfig"], hash: "15" },
  ];
}

describe("mobile iOS OTA configuration and publishing", () => {
  it.skipIf(process.platform === "win32")(
    "validates real X.509 code-signing certs, rejects bogus/non-codesigning/combined PEMs, and matches private keys",
    () => {
      const dir = mkdtempSync(path.join(tmpdir(), "opensteer-ota-cert-"));
      try {
        const good = createTestCertPair(dir, { codeSigning: true });
        const other = createTestCertPair(dir, { codeSigning: true });
        const noCodeSigning = createTestCertPair(dir, { codeSigning: false });

        const normalized = normalizeCertificateFile(mobileRoot, good.certPath);
        expect(path.isAbsolute(normalized.path)).toBe(false);
        expect(path.join(mobileRoot, normalized.path)).toBe(good.certPath);

        const validatedKey = validateUpdatesPrivateKeyFile(good.keyPath, dir);
        expect(() =>
          assertCertificateMatchesPrivateKey(normalized.pem, validatedKey.key),
        ).not.toThrow();

        const otherKey = validateUpdatesPrivateKeyFile(other.keyPath, dir);
        expect(() => assertCertificateMatchesPrivateKey(normalized.pem, otherKey.key)).toThrow(
          /does not match/u,
        );

        expect(() => normalizeCertificateFile(mobileRoot, noCodeSigning.certPath)).toThrow(
          /code-signing extended key usage/u,
        );

        const fakePath = path.join(dir, "fake.pem");
        writeFileSync(fakePath, "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n");
        expect(() => normalizeCertificateFile(mobileRoot, fakePath)).toThrow(
          /valid PEM-encoded X\.509/u,
        );

        const combinedPath = path.join(dir, "combined.pem");
        writeFileSync(combinedPath, `${good.certPem}\n${readFileSync(good.keyPath, "utf8")}`);
        expect(() => normalizeCertificateFile(mobileRoot, combinedPath)).toThrow(
          /private-key material/u,
        );

        expect(() => validateCodeSigningCertificatePem(good.certPem, 0)).toThrow(
          /not valid at the current time/u,
        );

        expect(
          buildEasUpdateArgs({
            channel: "production",
            message: "fix: composer focus (abc123456)",
            privateKeyPath: validatedKey.path,
          }),
        ).toStrictEqual([
          "update",
          "--platform",
          "ios",
          "--channel",
          "production",
          "--environment",
          "production",
          "--message",
          "fix: composer focus (abc123456)",
          "--private-key-path",
          validatedKey.path,
          "--json",
          "--non-interactive",
        ]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("strips preview/mock/override vars in iosUpdateEnv, enables strict production guard, and verifies published JSON", () => {
    const env = iosUpdateEnv(
      {
        OPENSTEER_MOBILE_EAS_PROJECT_ID: projectId,
        OPENSTEER_MOBILE_BUILD_NUMBER: "99",
        OPENSTEER_MOBILE_GOOGLE_SERVICES_FILE: "/missing.json",
        EXPO_PUBLIC_OPENSTEER_MOCK: "1",
        EXPO_PUBLIC_OPENSTEER_MOCK_PHONE: "away",
        EXPO_PUBLIC_OPENSTEER_BUILD_PROFILE: "preview",
        EXPO_PUBLIC_OPENSTEER_ACCOUNT_ORIGIN: "http://localhost:3000",
        __EXPO_ENV_LOADED: "1",
        EXPO_UPDATES_FINGERPRINT_OVERRIDE: "deadbeef",
        PATH: "/bin",
      },
      mobileRoot,
    );
    expect(env).toStrictEqual({
      OPENSTEER_MOBILE_EAS_PROJECT_ID: projectId,
      OPENSTEER_MOBILE_UPDATES_CHANNEL: "production",
      OPENSTEER_MOBILE_UPDATES_ENABLED: "1",
      OPENSTEER_MOBILE_STRICT_PRODUCTION: "1",
      OPENSTEER_MOBILE_EXPECTED_EAS_PROJECT_ID: projectId,
      OPENSTEER_MOBILE_EXPECTED_UPDATES_CHANNEL: "production",
      OPENSTEER_MOBILE_EXPECTED_CERTIFICATE_FILE: "",
      CI: "1",
      LANG: "en_US.UTF-8",
      EXPO_NO_DOTENV: "1",
      EXPO_PUBLIC_OPENSTEER_ACCOUNT_ORIGIN: "https://accounts.opensteer.com",
      EXPO_PUBLIC_OPENSTEER_PORTAL_ORIGIN: "https://app.opensteer.com",
      PATH: "/bin",
    });

    expect(() =>
      resolveIosUpdatesSettings(
        { OPENSTEER_MOBILE_EAS_PROJECT_ID: projectId, OPENSTEER_MOBILE_UPDATES_ENABLED: "0" },
        mobileRoot,
        { allowDisabled: false },
      ),
    ).toThrow(/updates to be enabled/u);

    expect(
      verifyPublishedEasUpdateJson(
        `Notice line\n${JSON.stringify([{ id: "u1", group: "g1", runtimeVersion: sampleHash }])}`,
        sampleHash,
      ),
    ).toStrictEqual([{ id: "u1", group: "g1", runtimeVersion: sampleHash }]);
    expect(() =>
      verifyPublishedEasUpdateJson(
        JSON.stringify([{ id: "u1", group: "g1", runtimeVersion: "b".repeat(40) }]),
        sampleHash,
      ),
    ).toThrow(/unexpected runtimeVersion/u);
  });

  it("parses CLI arguments cleanly and rejects unknown or missing values", () => {
    expect(
      parsePublishArgs([
        "--runtime",
        sampleHash,
        "--message",
        "hotfix",
        "--private-key",
        "/tmp/key.pem",
        "--dry-run",
      ]),
    ).toStrictEqual({
      help: false,
      fingerprintOnly: false,
      dryRun: true,
      runtime: sampleHash,
      archive: undefined,
      message: "hotfix",
      privateKey: "/tmp/key.pem",
    });
    expect(() => parsePublishArgs(["--runtime"])).toThrow(/requires a value/u);
    expect(() => parsePublishArgs(["--wat"])).toThrow(/Unknown argument/u);
  });

  it("requires actual native directory sources and blocks config-only autolinking or leaked .build artifacts", () => {
    const complete = parseMobileIosFingerprint(
      `Loaded environment\n${JSON.stringify({
        hash: sampleHash,
        sources: validCompleteSources(),
      })}`,
    );
    expect(() =>
      assertMobileIosFingerprintComplete(complete, { expectSigned: false }),
    ).not.toThrow();
    expect(() => assertMobileIosFingerprintComplete(complete, { expectSigned: true })).toThrow(
      /updateSigningCertificate/u,
    );

    // Config-only autolinking blobs without actual native dirs must be rejected.
    const configBlobsOnly = {
      hash: sampleHash,
      sources: [
        {
          type: "contents",
          id: "expoAutolinkingConfig:ios",
          reasons: ["expoAutolinkingIos"],
          hash: "1",
        },
        {
          type: "contents",
          id: "rncoreAutolinkingConfig:ios",
          reasons: ["rncoreAutolinkingIos"],
          hash: "2",
        },
        ...validCompleteSources().filter(
          (s) =>
            !s.reasons?.includes("expoAutolinkingIos") &&
            !s.reasons?.includes("rncoreAutolinkingIos"),
        ),
      ],
    };
    expect(() =>
      assertMobileIosFingerprintComplete(configBlobsOnly, { expectSigned: false }),
    ).toThrow(/expoAutolinkingIos:modules\/dictation\/ios/u);

    const leakedBuild = {
      hash: sampleHash,
      sources: [
        ...validCompleteSources(),
        {
          type: "dir",
          filePath: "modules/iphone-apps/ios/.build/debug",
          reasons: ["expoAutolinkingIos"],
          hash: "99",
        },
      ],
    };
    expect(() => assertMobileIosFingerprintComplete(leakedBuild, { expectSigned: false })).toThrow(
      /SwiftPM build output/u,
    );
  });

  it("reads EXUpdates.bundle/fingerprint from .xcarchive, .app, or direct file", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "opensteer-archive-"));
    try {
      const bundleDir = path.join(
        dir,
        "Opensteer.xcarchive/Products/Applications/Opensteer.app/EXUpdates.bundle",
      );
      mkdirSync(bundleDir, { recursive: true });
      const fpFile = path.join(bundleDir, "fingerprint");
      writeFileSync(fpFile, `${sampleHash}\n`);

      expect(readArchiveRuntimeVersion(path.join(dir, "Opensteer.xcarchive"))).toBe(sampleHash);
      expect(
        readArchiveRuntimeVersion(
          path.join(dir, "Opensteer.xcarchive/Products/Applications/Opensteer.app"),
        ),
      ).toBe(sampleHash);
      expect(readArchiveRuntimeVersion(fpFile)).toBe(sampleHash);

      const emptyArchive = path.join(dir, "Empty.xcarchive");
      mkdirSync(emptyArchive);
      expect(() => readArchiveRuntimeVersion(emptyArchive)).toThrow(
        /EXUpdates\.bundle\/fingerprint/u,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "verifies generated Expo.plist including exact code-signing certificate bytes",
    () => {
      const iosDir = mkdtempSync(path.join(tmpdir(), "opensteer-plist-"));
      try {
        const good = createTestCertPair(iosDir, { codeSigning: true });
        const other = createTestCertPair(iosDir, { codeSigning: true });
        const supporting = path.join(iosDir, "Opensteer/Supporting");
        mkdirSync(supporting, { recursive: true });
        const plistPath = path.join(supporting, "Expo.plist");

        writeFileSync(
          plistPath,
          plist.build({
            EXUpdatesEnabled: true,
            EXUpdatesURL: `https://u.expo.dev/${projectId}`,
            EXUpdatesRequestHeaders: { "expo-channel-name": "production" },
            EXUpdatesCheckOnLaunch: "ALWAYS",
            EXUpdatesLaunchWaitMs: 0,
            EXUpdatesRuntimeVersion: "file:fingerprint",
          }),
        );
        expect(() =>
          verifyPreparedIosUpdatesConfig(iosDir, mobileRoot, {
            enabled: true,
            projectId,
            channel: "production",
          }),
        ).not.toThrow();
        expect(() =>
          verifyPreparedIosUpdatesConfig(iosDir, mobileRoot, {
            enabled: true,
            projectId,
            channel: "production",
            certificatePem: good.certPem,
          }),
        ).toThrow(/EXUpdatesCodeSigningCertificate/u);

        writeFileSync(
          plistPath,
          plist.build({
            EXUpdatesEnabled: true,
            EXUpdatesURL: `https://u.expo.dev/${projectId}`,
            EXUpdatesRequestHeaders: { "expo-channel-name": "production" },
            EXUpdatesCheckOnLaunch: "ALWAYS",
            EXUpdatesLaunchWaitMs: 0,
            EXUpdatesRuntimeVersion: "file:fingerprint",
            EXUpdatesCodeSigningCertificate: good.certPem,
            EXUpdatesCodeSigningMetadata: { keyid: "main", alg: "rsa-v1_5-sha256" },
          }),
        );
        expect(() =>
          verifyPreparedIosUpdatesConfig(iosDir, mobileRoot, {
            enabled: true,
            projectId,
            channel: "production",
            certificatePem: good.certPem,
          }),
        ).not.toThrow();
        expect(() =>
          verifyPreparedIosUpdatesConfig(iosDir, mobileRoot, {
            enabled: true,
            projectId,
            channel: "production",
            certificatePem: other.certPem,
          }),
        ).toThrow(/does not match/u);

        writeFileSync(plistPath, plist.build({ EXUpdatesEnabled: false }));
        expect(() =>
          verifyPreparedIosUpdatesConfig(iosDir, mobileRoot, { enabled: false }),
        ).not.toThrow();
      } finally {
        rmSync(iosDir, { recursive: true, force: true });
      }
    },
  );
});
