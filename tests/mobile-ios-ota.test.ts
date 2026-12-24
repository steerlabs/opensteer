import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertCertificateMatchesPrivateKey,
  assertMobileIosFingerprintComplete,
  normalizeCertificateFile,
  parseEasProjectId,
  parseMobileIosFingerprint,
  parseRuntimeVersion,
  validateCodeSigningCertificatePem,
  validateUpdatesPrivateKeyFile,
  verifyExpoUpdatesPlist,
  verifyPublishedUpdateGroup,
} from "../scripts/mobile-ios-ota.ts";

const mobileRoot = path.resolve(import.meta.dirname, "../apps/mobile");
const projectId = "11111111-1111-4111-8111-111111111111";
const sampleHash = "a".repeat(40);
const group = "22222222-2222-4222-8222-222222222222";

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
    {
      type: "dir",
      filePath: "modules/bounded-commits/ios",
      reasons: ["expoAutolinkingIos"],
      hash: "1",
    },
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

describe("mobile iOS OTA checks", () => {
  it.skipIf(process.platform === "win32")(
    "takes only a real code-signing certificate inside apps/mobile, and matches it to its key",
    () => {
      // Under apps/mobile (its .expo is ignored), because a certificate must ship in the build.
      mkdirSync(path.join(mobileRoot, ".expo"), { recursive: true });
      const dir = mkdtempSync(path.join(mobileRoot, ".expo", "ota-cert-test-"));
      const outside = mkdtempSync(path.join(tmpdir(), "opensteer-ota-cert-"));
      try {
        const good = createTestCertPair(dir, { codeSigning: true });
        const other = createTestCertPair(dir, { codeSigning: true });
        const noCodeSigning = createTestCertPair(dir, { codeSigning: false });

        const normalized = normalizeCertificateFile(mobileRoot, good.certPath);
        expect(normalized.path).toBe(`./${path.relative(mobileRoot, good.certPath)}`);
        expect(normalizeCertificateFile(mobileRoot, normalized.path).pem).toBe(normalized.pem);

        const elsewhere = createTestCertPair(outside, { codeSigning: true });
        expect(() => normalizeCertificateFile(mobileRoot, elsewhere.certPath)).toThrow(
          /inside apps\/mobile/u,
        );
        expect(() => normalizeCertificateFile(mobileRoot, "./missing.pem")).toThrow(
          /does not exist/u,
        );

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
      } finally {
        rmSync(dir, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  it("parses project IDs and runtime fingerprints strictly", () => {
    expect(parseEasProjectId(` ${projectId} `)).toBe(projectId);
    expect(() => parseEasProjectId("not-a-uuid")).toThrow(/EAS project UUID/u);
    expect(() => parseEasProjectId(undefined)).toThrow(/EAS project UUID/u);
    expect(parseRuntimeVersion(sampleHash.toUpperCase(), "x")).toBe(sampleHash);
    expect(() => parseRuntimeVersion("1.0.0", "x")).toThrow(/hex runtime fingerprint/u);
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

  describe("a built app's Expo.plist", () => {
    const plist = (overrides: Record<string, unknown> = {}) => ({
      EXUpdatesEnabled: true,
      EXUpdatesURL: `https://u.expo.dev/${projectId}`,
      EXUpdatesRequestHeaders: { "expo-channel-name": "beta" },
      EXUpdatesCheckOnLaunch: "ALWAYS",
      EXUpdatesLaunchWaitMs: 0,
      EXUpdatesRuntimeVersion: "file:fingerprint",
      ...overrides,
    });
    const expected = { projectId, channel: "beta" };

    it("passes when it is the track and project the release built", () => {
      expect(() => verifyExpoUpdatesPlist(plist(), expected)).not.toThrow();
    });

    it.each([
      [{ EXUpdatesEnabled: false }, /EXUpdatesEnabled/u],
      [{ EXUpdatesURL: "https://u.expo.dev/other" }, /EXUpdatesURL/u],
      [{ EXUpdatesRequestHeaders: { "expo-channel-name": "stable" } }, /expo-channel-name/u],
      [{ EXUpdatesRequestHeaders: undefined }, /expo-channel-name/u],
      [{ EXUpdatesCheckOnLaunch: "NEVER" }, /EXUpdatesCheckOnLaunch/u],
      [{ EXUpdatesLaunchWaitMs: 5000 }, /EXUpdatesLaunchWaitMs/u],
      [{ EXUpdatesRuntimeVersion: "1.0.0" }, /EXUpdatesRuntimeVersion/u],
      [{ EXUpdatesCodeSigningCertificate: "pem" }, /unexpectedly contains/u],
    ])("refuses %o", (overrides, message) => {
      expect(() => verifyExpoUpdatesPlist(plist(overrides), expected)).toThrow(message);
    });

    it("requires the signing certificate a signed build was made with", () => {
      expect(() => verifyExpoUpdatesPlist(plist(), { ...expected, certificatePem: "pem" })).toThrow(
        /missing EXUpdatesCodeSigningCertificate/u,
      );
    });
  });

  describe("a published update group", () => {
    it("reads `eas update --json`", () => {
      const stdout = `Publishing...\n${JSON.stringify([
        { id: "u1", group, platform: "ios", runtimeVersion: sampleHash, branch: "beta" },
      ])}`;
      expect(verifyPublishedUpdateGroup(stdout, sampleHash)).toStrictEqual({
        group,
        runtimeVersion: sampleHash,
      });
    });

    it("reads `eas update:republish --json`", () => {
      const stdout = JSON.stringify([
        { id: "u2", group, platform: "ios", runtime: { version: sampleHash } },
      ]);
      expect(verifyPublishedUpdateGroup(stdout, sampleHash).group).toBe(group);
    });

    it.each([
      ["no JSON", "done", /no JSON update list/u],
      ["an empty list", "[]", /empty update list/u],
      [
        "two groups",
        JSON.stringify([
          { group, platform: "ios", runtimeVersion: sampleHash },
          { group: group.replace(/2/gu, "3"), platform: "ios", runtimeVersion: sampleHash },
        ]),
        /2 update groups/u,
      ],
      [
        "an Android update",
        JSON.stringify([{ group, platform: "android", runtimeVersion: sampleHash }]),
        /android update/u,
      ],
      [
        "another runtime",
        JSON.stringify([{ group, platform: "ios", runtimeVersion: "b".repeat(40) }]),
        /expected a{40}/u,
      ],
    ])("refuses %s", (_name, stdout, message) => {
      expect(() => verifyPublishedUpdateGroup(stdout, sampleHash)).toThrow(message);
    });
  });
});
