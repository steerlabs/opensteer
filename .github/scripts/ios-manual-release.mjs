import { sign } from "node:crypto";

const app = "6790934479";

// EAS Submit only uploads an IPA. Set the release policy on the actual iOS
// version in App Store Connect, before anyone can submit that build for review.
export async function requireManualRelease(version, request) {
  if (!/^\d+\.\d+\.\d+$/u.test(version)) throw Error("Expected the iOS version");
  const type = "appStoreVersions";
  const { data } = await request(
    `apps/${app}/${type}?filter[platform]=IOS&filter[versionString]=${version}`,
  );
  const [existing] = data;
  const matches = (record) =>
    record?.attributes?.platform === "IOS" && record.attributes.versionString === version;
  if (data.length > 1 || (existing && !matches(existing)))
    throw Error("Unexpected App Store version");
  if (existing?.attributes.releaseType === "MANUAL") return;
  const result = existing
    ? await request(`${type}/${existing.id}`, "PATCH", {
        type,
        id: existing.id,
        attributes: { releaseType: "MANUAL" },
      })
    : await request(type, "POST", {
        type,
        attributes: { platform: "IOS", versionString: version, releaseType: "MANUAL" },
        relationships: { app: { data: { type: "apps", id: app } } },
      });
  if (!matches(result.data) || result.data.attributes.releaseType !== "MANUAL")
    throw Error(`Apple did not confirm manual release for ${version}`);
}

if (import.meta.main) {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(
      "Usage: VERSION=X.Y.Z node .github/scripts/ios-manual-release.mjs\nSets the App Store version to manual release. Needs APPLE_API_KEY_P8, APPLE_API_KEY_ID and APPLE_API_ISSUER.",
    );
    process.exit(0);
  }
  const {
    APPLE_API_KEY_P8: key,
    APPLE_API_KEY_ID: kid,
    APPLE_API_ISSUER: iss,
    VERSION,
  } = process.env;
  if (!key || !kid || !iss)
    throw Error("Manual release requires the App Store Connect team API key");
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const iat = Math.floor(Date.now() / 1000);
  const payload = `${encode({ alg: "ES256", kid, typ: "JWT" })}.${encode({ iss, iat, exp: iat + 300, aud: "appstoreconnect-v1" })}`;
  const signature = sign("sha256", Buffer.from(payload), {
    key,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  await requireManualRelease(VERSION, async (path, method = "GET", data) => {
    const response = await fetch(`https://api.appstoreconnect.apple.com/v1/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${payload}.${signature}`,
        "content-type": "application/json",
      },
      ...(data ? { body: JSON.stringify({ data }) } : {}),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok)
      throw Error(`App Store Connect ${method} ${path} failed (${response.status})`);
    return response.json();
  });
}
