import { createHmac, timingSafeEqual } from "node:crypto";
import { appOriginKey, appOriginShareParameter } from "@opensteer/shared/appFrame";

/**
 * An app's share link: its address plus `?opensteer-share=<accessId>.<mac>`, a signed reference
 * to one entry of its access list. Nothing secret is stored: the Home can show the owner the same
 * link again at any time, and revoking the entry ends it. Only a Home with an address other people
 * can reach (an app host suffix) has links.
 */
export interface AppShareLinks {
  link(appId: string, accessId: string): string;
  /** The entry a share value names for this app, when its mac is this Home's; else undefined. */
  accessId(appId: string, value: string): string | undefined;
}

export function appShareLinks(signingKey: Uint8Array, appHostSuffix: string): AppShareLinks {
  // Its own label under the app-origin signing key: a link's mac is never a cookie's signature.
  const key = createHmac("sha256", signingKey).update("opensteer-app-share-v1").digest();
  const mac = (appId: string, accessId: string) =>
    createHmac("sha256", key).update(`${appId}\n${accessId}`).digest("base64url");
  return {
    link: (appId, accessId) =>
      `https://${appOriginKey(appId)}.${appHostSuffix}/?${appOriginShareParameter}=${accessId}.${mac(appId, accessId)}`,
    accessId(appId, value) {
      // Its shape first, before any HMAC: an access id's form, then a 32-byte mac in base64url.
      const shape =
        /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/u.exec(
          value,
        );
      if (!shape) return undefined;
      const [, accessId, signature] = shape as unknown as [string, string, string];
      const expected = Buffer.from(mac(appId, accessId));
      const provided = Buffer.from(signature);
      return provided.length === expected.length && timingSafeEqual(provided, expected)
        ? accessId
        : undefined;
    },
  };
}
