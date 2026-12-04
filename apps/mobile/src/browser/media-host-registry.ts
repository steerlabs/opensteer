import type { HostAuthorization } from "../platform/host-network.js";

export interface MobileMediaHostBinding {
  readonly origin: string;
  readonly authorization: HostAuthorization;
}

export interface ResolvedMobileMediaEndpoint {
  readonly endpointUrl: string;
  readonly authHeader: string;
  readonly apiVersion: string;
}

const bindings = new WeakMap<object, MobileMediaHostBinding>();

export function registerMobileMediaHost(client: object, binding: MobileMediaHostBinding): void {
  bindings.set(client, binding);
}

export function hasMobileMediaHost(client: object): boolean {
  return bindings.has(client);
}

export function getMobileMediaHost(client: object): MobileMediaHostBinding | null {
  return bindings.get(client) ?? null;
}

export function mediaWebSocketUrlForOrigin(origin: string): string {
  const url = new URL("/v1/media", origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}
