import type { MediaSubscribeTarget } from "@opensteer/media";
import type { BrowserPictureGeometry } from "@opensteer/client/host";
import type { HostAuthorization } from "../platform/host-network.js";

export interface MobileMediaHostBinding {
  readonly origin: string;
  readonly authorization: HostAuthorization;
  readonly apiVersion?: () => number;
}

export interface ResolvedMobileMediaEndpoint {
  readonly endpointUrl: string;
  readonly authHeader: string;
  readonly apiVersion: string;
}

/** What a mock Home's media link would draw for a target. */
export interface MobileMockPicture {
  readonly image: Uint8Array<ArrayBuffer>;
  readonly geometry: BrowserPictureGeometry;
}

/**
 * A mock Home's pictures. The mock app draws them through a stand-in for the native media
 * surface, so a mock page takes the same path, state and input rules as a real one.
 */
export interface MobileMockMedia {
  read(target: MediaSubscribeTarget): MobileMockPicture | null;
  subscribe(target: MediaSubscribeTarget, listener: () => void): () => void;
}

const bindings = new WeakMap<object, MobileMediaHostBinding>();
const mocks = new WeakMap<object, MobileMockMedia>();

export function registerMobileMediaHost(client: object, binding: MobileMediaHostBinding): void {
  bindings.set(client, binding);
}

export function getMobileMediaHost(client: object): MobileMediaHostBinding | null {
  return bindings.get(client) ?? null;
}

export function registerMobileMockMedia(client: object, media: MobileMockMedia): void {
  mocks.set(client, media);
}

export function getMobileMockMedia(client: object): MobileMockMedia | null {
  return mocks.get(client) ?? null;
}

export function mediaWebSocketUrlForOrigin(origin: string): string {
  const url = new URL("/v1/media", origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}
