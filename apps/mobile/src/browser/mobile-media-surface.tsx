import type { MediaSubscribeTarget } from "@opensteer/media";
import { useCallback, useState } from "react";
import { type ViewProps } from "react-native";
import {
  nativeMediaSurfaceView,
  type NativeMediaStatePayload,
} from "../computers/phone-display-native.js";
import { getMobileMockMedia } from "./media-host-registry.js";
import { MockMediaSurface } from "./mock-media-surface.js";
import { useMobileMediaEndpoint } from "./use-mobile-media-endpoint.js";

interface MediaSurfaceProps extends ViewProps {
  readonly hostClient: object;
  readonly target: MediaSubscribeTarget | null;
  readonly active: boolean;
  readonly mode: "control" | "watch";
  readonly preserve?: boolean;
  readonly upscale: boolean;
  readonly zoomScale?: number;
  readonly cornerRadius: number;
  readonly onState: (state: NativeMediaStatePayload) => void;
}

/** One native picture surface for every media target, with the mock Home at the same boundary. */
export function MobileMediaSurface({
  hostClient,
  onState,
  zoomScale = 1,
  ...props
}: MediaSurfaceProps) {
  const mock = getMobileMockMedia(hostClient);
  const [NativeSurface] = useState(() => (mock ? null : nativeMediaSurfaceView()));
  const { endpoint, refreshAuth } = useMobileMediaEndpoint(hostClient, mock === null);
  const onMediaState = useCallback(
    ({ nativeEvent }: { nativeEvent: NativeMediaStatePayload }) => {
      onState(nativeEvent);
      if (nativeEvent.reason === "auth-expired") refreshAuth();
    },
    [onState, refreshAuth],
  );
  if (mock) return <MockMediaSurface media={mock} {...props} onMediaState={onMediaState} />;
  return NativeSurface && endpoint ? (
    <NativeSurface {...props} {...endpoint} onMediaState={onMediaState} zoomScale={zoomScale} />
  ) : null;
}
