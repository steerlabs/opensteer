import { isIP } from "node:net";
import type { FastifyRequest } from "fastify";

function isTrustedIngressProxyIp(address: string): boolean {
  const normalized = address.startsWith("::ffff:") ? address.slice("::ffff:".length) : address;
  if (normalized === "::1" || normalized === "127.0.0.1" || normalized.startsWith("127.")) {
    return true;
  }
  if (normalized.startsWith("10.") || normalized.startsWith("192.168.")) return true;
  if (normalized.startsWith("172.")) {
    const second = Number(normalized.split(".")[1]);
    return Number.isInteger(second) && second >= 16 && second <= 31;
  }
  // Google Cloud External HTTP(S) Load Balancer proxy ranges (35.191.0.0/16, 130.211.0.0/22).
  if (normalized.startsWith("35.191.")) return true;
  if (normalized.startsWith("130.211.")) {
    const third = Number(normalized.split(".")[2]);
    return Number.isInteger(third) && third >= 0 && third <= 3;
  }
  const lower = normalized.toLowerCase();
  return lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe80:");
}

export function requestSourceAddress(
  request: Pick<FastifyRequest, "ip" | "headers">,
): string | undefined {
  const peerIp = isIP(request.ip) !== 0 ? request.ip : undefined;
  // Only trust X-Forwarded-For when the direct TCP peer is a trusted private,
  // loopback, or GCP load-balancer proxy. Production accounts.opensteer.com
  // sits directly behind GKE Gateway (which replaces X-Forwarded-For with the
  // transport client IP) and edge-router (Caddy), never Cloudflare — so ignore
  // cf-connecting-ip and select the rightmost non-proxy hop.
  if (peerIp && isTrustedIngressProxyIp(peerIp)) {
    const forwarded = request.headers["x-forwarded-for"];
    const raw = Array.isArray(forwarded) ? forwarded.join(",") : forwarded;
    if (typeof raw === "string") {
      const hops = raw
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => isIP(entry) !== 0);
      for (let index = hops.length - 1; index >= 0; index -= 1) {
        if (!isTrustedIngressProxyIp(hops[index]!)) return hops[index];
      }
      if (hops.length > 0) return hops[hops.length - 1];
    }
  }
  return peerIp;
}
