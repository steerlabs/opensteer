import { sign } from "node:crypto";

export function appStoreConnect(env = process.env) {
  const { APPLE_API_KEY_P8: key, APPLE_API_KEY_ID: kid, APPLE_API_ISSUER: iss } = env;
  if (!key || !kid || !iss) throw Error("App Store Connect requires a team API key");
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return async (path, method = "GET", data) => {
    // Processing and propagation can outlast a token. Sign each request at send time.
    const iat = Math.floor(Date.now() / 1000);
    const payload = `${encode({ alg: "ES256", kid, typ: "JWT" })}.${encode({ iss, iat, exp: iat + 300, aud: "appstoreconnect-v1" })}`;
    const signature = sign("sha256", Buffer.from(payload), {
      key,
      dsaEncoding: "ieee-p1363",
    }).toString("base64url");
    const response = await fetch(`https://api.appstoreconnect.apple.com/v1/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${payload}.${signature}`,
        "content-type": "application/json",
      },
      ...(data ? { body: JSON.stringify({ data }) } : {}),
      signal: AbortSignal.timeout(20_000),
      redirect: "error",
    });
    if (!response.ok) {
      const failure = Error(`App Store Connect ${method} ${path} failed (${response.status})`);
      failure.status = response.status;
      failure.retryAfter = Number(response.headers.get("retry-after"));
      throw failure;
    }
    return response.status === 204 ? undefined : response.json();
  };
}
