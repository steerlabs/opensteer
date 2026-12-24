import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ANDROID_PACKAGE_NAME,
  assertMobileAndroidFingerprintComplete,
  verifyAndroidManifest,
  verifyBundleConfig,
  verifyBundleZip,
  verifyElfAlignment,
  verifyNativeLibraries,
  verifyPublishedUpdateGroup,
  verifyUploadCertificate,
} from "../scripts/mobile-android-ota.ts";

const fingerprint = "a".repeat(40);
const group = "12345678-1111-4111-8111-111111111111";
const expected = {
  projectId: "00000000-0000-4000-8000-000000000000",
  channel: "beta",
  version: "0.1.42",
  fingerprint,
} as const;

describe("16 KB page size", () => {
  function elf() {
    const bytes = Buffer.alloc(64 + 3 * 56);
    bytes.writeUInt32LE(0x464c457f);
    bytes[4] = 2;
    bytes[5] = 1;
    bytes.writeBigUInt64LE(64n, 32);
    bytes.writeUInt16LE(56, 54);
    bytes.writeUInt16LE(3, 56);
    for (const [i, alignment] of [16384n, 8n, 65536n].entries()) {
      bytes.writeUInt32LE(i === 1 ? 2 : 1, 64 + i * 56);
      bytes.writeBigUInt64LE(alignment, 64 + i * 56 + 48);
    }
    return bytes;
  }
  it("checks all PT_LOAD headers and skips other segments", () => {
    expect(() => verifyElfAlignment(elf())).not.toThrow();
    for (const size of [0n, 4096n, 16385n]) {
      const bytes = elf();
      bytes.writeBigUInt64LE(size, 64 + 112 + 48);
      expect(() => verifyElfAlignment(bytes, "libmedia.so")).toThrow(/libmedia.so: PT_LOAD 2/);
    }
  });
  it("requires matching page offsets even with a valid large p_align", () => {
    const bytes = elf();
    const last = 64 + 2 * 56;
    bytes.writeBigUInt64LE(0x123n, last + 8);
    bytes.writeBigUInt64LE(0x8123n, last + 16);
    verifyElfAlignment(bytes);
    bytes.writeBigUInt64LE(0x9123n, last + 16);
    expect(() => verifyElfAlignment(bytes)).toThrow(/PT_LOAD 2.*modulo 16 KB/);
  });
  it("requires PAGE_ALIGNMENT_16K with uncompressed native libraries in BundleConfig", () => {
    const valid = {
      optimizations: {
        uncompressNativeLibraries: { enabled: true, alignment: "PAGE_ALIGNMENT_16K" },
      },
    };
    expect(() => verifyBundleConfig(JSON.stringify(valid))).not.toThrow();
    for (const [bad, pattern] of [
      [{}, /uncompressed native libraries/],
      [
        {
          optimizations: {
            uncompressNativeLibraries: { enabled: false, alignment: "PAGE_ALIGNMENT_16K" },
          },
        },
        /uncompressed native libraries/,
      ],
      [{ optimizations: { uncompressNativeLibraries: { enabled: true } } }, /PAGE_ALIGNMENT_16K/],
      [
        {
          optimizations: {
            uncompressNativeLibraries: { enabled: true, alignment: "PAGE_ALIGNMENT_4K" },
          },
        },
        /PAGE_ALIGNMENT_16K.*PAGE_ALIGNMENT_4K/,
      ],
      [
        {
          optimizations: {
            uncompressNativeLibraries: { enabled: true, alignment: "PAGE_ALIGNMENT_UNSPECIFIED" },
          },
        },
        /PAGE_ALIGNMENT_16K/,
      ],
    ] as const) {
      expect(() => verifyBundleConfig(JSON.stringify(bad))).toThrow(pattern);
    }
  });
  it("checks ZIP local/central header integrity and rejects duplicate entries", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "opensteer-zip-"));
    const bundle = path.join(dir, "test.aab");
    const name = "base/lib/arm64-v8a/libtest.so";
    const zip = (duplicate = false) =>
      execFileSync("python3", [
        "-c",
        `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w") as bundle:
    bundle.writestr(sys.argv[2], b"test", compress_type=zipfile.ZIP_DEFLATED)
    if sys.argv[3] == "1":
        bundle.writestr(sys.argv[2], b"dup", compress_type=zipfile.ZIP_DEFLATED)
    bundle.writestr("base/manifest/AndroidManifest.xml", b"test")
`,
        bundle,
        name,
        duplicate ? "1" : "0",
      ]);
    try {
      zip(false);
      expect(verifyBundleZip(bundle)).toContain(name);
      zip(true);
      expect(() => verifyBundleZip(bundle)).toThrow(`Duplicate AAB entry: ${name}`);
      zip(false);
      const bytes = readFileSync(bundle);
      bytes.writeUInt16LE(0, 8);
      writeFileSync(bundle, bytes);
      expect(() => verifyBundleZip(bundle)).toThrow("Inconsistent ZIP local header");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("rejects truncated tables, bad magic, wrong class or byte order, no loads and out-of-range offsets", () => {
    for (const bytes of [
      elf().subarray(0, 20),
      elf().subarray(0, -1),
      elf().fill(0, 0, 4),
      elf().fill(1, 4, 5),
      elf().fill(2, 5, 6),
      elf().fill(0, 64),
      elf().fill(255, 32, 40),
      elf().fill(0, 54, 56),
    ]) {
      expect(() => verifyElfAlignment(bytes)).toThrow(/ELF/);
    }
  });
});

function certificate(cn: string) {
  return execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "2",
      "-subj",
      `/CN=${cn}/O=Test`,
      "-keyout",
      "/dev/null",
      "-addext",
      "extendedKeyUsage=codeSigning",
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  );
}

function metadata(key: string, value: string) {
  return `<meta-data android:name="expo.modules.updates.${key}" android:value="${value.replaceAll('"', "&quot;").replaceAll("\n", "&#10;")}"/>`;
}
const manifest = `<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="${ANDROID_PACKAGE_NAME}" android:versionName="0.1.42" android:versionCode="78">
<application android:debuggable="false" android:extractNativeLibs="false">
${metadata("ENABLED", "true")}
${metadata("EXPO_UPDATE_URL", `https://u.expo.dev/${expected.projectId}`)}
${metadata("EXPO_UPDATES_CHECK_ON_LAUNCH", "ALWAYS")}
${metadata("EXPO_UPDATES_LAUNCH_WAIT_MS", "0")}
${metadata("UPDATES_CONFIGURATION_REQUEST_HEADERS_KEY", '{"expo-channel-name":"beta"}')}
${metadata("EXPO_RUNTIME_VERSION", "@string/expo_runtime_version")}
<activity android:exported="true"><intent-filter>
<action android:name="android.intent.action.VIEW"/>
<category android:name="android.intent.category.DEFAULT"/>
<category android:name="android.intent.category.BROWSABLE"/>
<data android:scheme="com.opensteer.mobile"/>
</intent-filter></activity>
</application></manifest>`;
const resources = { runtimeVersion: "file:fingerprint", fingerprint };
describe("AAB verification", () => {
  it("requires the Play ABIs by default, with matching library names in both directions", () => {
    const arm64 = "base/lib/arm64-v8a/libapp.so";
    const arm32 = "base/lib/armeabi-v7a/libapp.so";
    const x64 = "base/lib/x86_64/libapp.so";
    expect(verifyNativeLibraries([arm32, arm64])).toEqual([arm64]);
    expect(verifyNativeLibraries([arm64], ["arm64-v8a"])).toEqual([arm64]);
    expect(verifyNativeLibraries([x64, arm64], ["arm64-v8a", "x86_64"])).toEqual([x64, arm64]);
    expect(() => verifyNativeLibraries([arm32])).toThrow("arm64-v8a");
    expect(() => verifyNativeLibraries([arm64])).toThrow("armeabi-v7a");
    expect(() => verifyNativeLibraries([arm32, arm64, x64])).toThrow("Unexpected Android ABI");
    expect(() => verifyNativeLibraries([], [])).toThrow("ABI");
    for (const extra of [arm64, arm32]) {
      expect(() =>
        verifyNativeLibraries([arm64, arm32, extra.replace("libapp", "libextra")]),
      ).toThrow("libextra.so");
    }
  });
  it("resolves the Expo runtime resource and asset, or an inline runtime", async () => {
    expect(await verifyAndroidManifest(manifest, expected, resources)).toEqual({ versionCode: 78 });
    await verifyAndroidManifest(
      manifest.replace("@string/expo_runtime_version", "string:" + fingerprint),
      expected,
    );
    await expect(
      verifyAndroidManifest(manifest, expected, { ...resources, fingerprint: "b".repeat(40) }),
    ).rejects.toThrow("EXPO_RUNTIME_VERSION");
    await expect(verifyAndroidManifest(manifest, expected)).rejects.toThrow("EXPO_RUNTIME_VERSION");
  });
  it.each([
    ["com.opensteer.mobile", "com.other", "application ID"],
    ["0.1.42", "0.1.43", "versionName"],
    ['versionCode="78"', 'versionCode="0"', "versionCode"],
    ['versionCode="78"', 'versionCode="1.1"', "versionCode"],
    ['versionCode="78"', 'versionCode="2100000001"', "versionCode"],
    ['debuggable="false"', 'debuggable="true"', "debuggable"],
    ['extractNativeLibs="false"', 'extractNativeLibs="true"', "extractNativeLibs"],
    ['exported="true"', 'exported="false"', "OAuth"],
    ['android:exported="true"', "", "OAuth"],
    ['android:exported="true"', 'android:exported="true" android:enabled="false"', "OAuth"],
    [
      'android:exported="true"',
      'android:exported="true" android:enabled="@bool/callback_enabled"',
      "OAuth",
    ],
    ["<application ", '<application android:enabled="false" ', "enabled"],
    ["<application ", '<application android:enabled="@bool/app_enabled" ', "enabled"],
    ["android.intent.action.VIEW", "android.intent.action.MAIN", "OAuth"],
    ["android.intent.category.DEFAULT", "android.intent.category.LAUNCHER", "OAuth"],
    ["android.intent.category.BROWSABLE", "android.intent.category.LAUNCHER", "OAuth"],
    ['scheme="com.opensteer.mobile"', 'scheme="wrong"', "OAuth"],
    [
      '<data android:scheme="com.opensteer.mobile"/>',
      '<data android:scheme="com.opensteer.mobile" android:host="other.example"/>',
      "OAuth",
    ],
    [
      '<data android:scheme="com.opensteer.mobile"/>',
      '<data android:scheme="com.opensteer.mobile"/><data android:host="other.example"/>',
      "OAuth",
    ],
    [
      '<data android:scheme="com.opensteer.mobile"/>',
      '<data android:scheme="com.opensteer.mobile" android:mimeType="text/plain"/>',
      "OAuth",
    ],
    [
      '<data android:scheme="com.opensteer.mobile"/>',
      '<data android:scheme="com.opensteer.mobile"/><data android:mimeType="text/plain"/>',
      "OAuth",
    ],
    [
      '<data android:scheme="com.opensteer.mobile"/>',
      '<data android:scheme="com.opensteer.mobile" android:pathPrefix="/other"/>',
      "OAuth",
    ],
    ["<data android:scheme", "</intent-filter><intent-filter><data android:scheme", "OAuth"],
    ['ENABLED" android:value="true', 'ENABLED" android:value="false', "ENABLED"],
    ["u.expo.dev", "invalid.example", "EXPO_UPDATE_URL"],
    ["beta", "stable", "expo-channel-name"],
    ["ALWAYS", "NEVER", "CHECK_ON_LAUNCH"],
    ['scheme="com.opensteer.mobile"', 'scheme="exp+opensteer"', "exp+opensteer"],
    ["</application>", metadata("ENABLED", "true") + "</application>", "duplicate"],
    [
      "</application>",
      metadata("CODE_SIGNING_ALLOW_UNSIGNED_MANIFESTS", "true") + "</application>",
      "unsigned",
    ],
  ])("rejects %s replaced by %s", async (from, to, reason) => {
    await expect(
      verifyAndroidManifest(manifest.replace(from, to), expected, resources),
    ).rejects.toThrow(reason);
  });
  it.each(["BLUETOOTH", "BLUETOOTH_ADMIN", "BLUETOOTH_CONNECT", "SYSTEM_ALERT_WINDOW"])(
    "rejects merged %s",
    async (permission) => {
      for (const tag of ["uses-permission", "uses-permission-sdk-23"]) {
        const xml = manifest.replace(
          "<application",
          `<${tag} android:name="android.permission.${permission}"/><application`,
        );
        await expect(verifyAndroidManifest(xml, expected, resources)).rejects.toThrow(permission);
      }
    },
  );
  it("requires the exact valid OTA certificate and metadata only on signed builds", async () => {
    const pem = certificate("OTA");
    const signed = { ...expected, certificatePem: pem };
    const xml = manifest.replace(
      "</application>",
      metadata("CODE_SIGNING_CERTIFICATE", pem) +
        metadata("CODE_SIGNING_METADATA", '{"keyid":"main","alg":"rsa-v1_5-sha256"}') +
        "</application>",
    );
    await verifyAndroidManifest(xml, signed, resources);
    await expect(verifyAndroidManifest(manifest, signed, resources)).rejects.toThrow("certificate");
    await expect(verifyAndroidManifest(xml, expected, resources)).rejects.toThrow("Unexpected");
    await expect(
      verifyAndroidManifest(xml.replace("rsa-v1_5-sha256", "invalid"), signed, resources),
    ).rejects.toThrow("algorithm");
  });
  it("rejects debug and expired Play upload certificates", () => {
    const production = new X509Certificate(certificate("Opensteer"));
    verifyUploadCertificate(production);
    expect(() => verifyUploadCertificate(production, production.validToDate.getTime() + 1)).toThrow(
      "Expired",
    );
    expect(() =>
      verifyUploadCertificate(new X509Certificate(certificate("Android Debug"))),
    ).toThrow("Debug");
  });
  it("pins the SHA-256 of the DER upload certificate when configured", () => {
    const cert = new X509Certificate(certificate("Upload"));
    const digest = createHash("sha256").update(cert.raw).digest("hex");
    verifyUploadCertificate(cert, Date.now(), digest);
    verifyUploadCertificate(cert, Date.now(), ` ${cert.fingerprint256}\n`);
    for (const pin of ["", "bad", "0".repeat(64), digest.slice(1)]) {
      expect(() => verifyUploadCertificate(cert, Date.now(), pin)).toThrow("SHA-256");
    }
  });
});

describe("OTA guards", () => {
  it("requires both autolinkers, native modules, app config and any signing certificate", () => {
    const sources = [
      ...[
        "composer-editor",
        "phone-browser",
        "phone-connection",
        "phone-display",
        "reader-focus",
        "remote-text-input",
        "notification-preview",
        "expo-updates",
      ].map((m) => ({
        type: "dir",
        filePath: `modules/${m}/android`,
        reasons: ["expoAutolinkingAndroid"],
        hash: "1",
      })),
      {
        type: "dir",
        filePath: "node_modules/react-native",
        reasons: ["rncoreAutolinkingAndroid"],
        hash: "2",
      },
      ...["expoConfig", "updateSigningCertificate"].map((id) => ({
        type: "contents",
        id,
        reasons: [id],
        hash: "3",
      })),
    ];
    assertMobileAndroidFingerprintComplete(sources, true);
    assertMobileAndroidFingerprintComplete(sources.slice(0, -1), false);
    for (const missing of sources)
      expect(() =>
        assertMobileAndroidFingerprintComplete(
          sources.map((s) => (s === missing ? { ...s, hash: null } : s)),
          true,
        ),
      ).toThrow(/missing/);
  });
  it("accepts EAS publish and republish formats and validates destination branch and runtime", () => {
    const published = {
      platform: "android",
      group,
      runtimeVersion: fingerprint,
      branch: "beta-branch",
    };
    const republished = {
      platform: "android",
      group,
      runtime: { version: fingerprint },
      branch: { id: "stable-id", name: "stable-branch" },
    };
    expect(
      verifyPublishedUpdateGroup("EAS\n" + JSON.stringify([published]), fingerprint, {
        branch: "beta-branch",
        branchId: "beta-id",
      }),
    ).toEqual({ group, runtimeVersion: fingerprint });
    expect(
      verifyPublishedUpdateGroup(JSON.stringify([republished]), fingerprint, {
        branch: "stable-branch",
        branchId: "stable-id",
      }),
    ).toEqual({ group, runtimeVersion: fingerprint });
    for (const list of [
      [],
      [published, published],
      [{ ...published, platform: "ios" }],
      [{ ...published, group: "?" }],
      [{ ...published, runtimeVersion: "wrong" }],
      [{ ...published, branch: "stable-branch" }],
      [{ ...published, branch: undefined }],
      [{ ...published, isRollBackToEmbedded: true }],
    ]) {
      expect(() =>
        verifyPublishedUpdateGroup(JSON.stringify(list), fingerprint, {
          branch: "beta-branch",
          branchId: "beta-id",
        }),
      ).toThrow();
    }
    expect(() =>
      verifyPublishedUpdateGroup(
        JSON.stringify([{ ...republished, branch: { id: "wrong-id", name: "stable-branch" } }]),
        fingerprint,
        { branch: "stable-branch", branchId: "stable-id" },
      ),
    ).toThrow(/unexpected branch/);
  });
});
