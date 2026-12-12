import type { HostClient } from "@opensteer/client/host";
import { useAppCover } from "@opensteer/client/react";
import type { PluginSummaryView } from "@opensteer/protocol";
import { IconGlyph } from "../icon-glyph.js";

export function OwnAppMark({
  className,
  hostClient,
  plugin,
}: {
  readonly className: string;
  readonly hostClient: HostClient;
  readonly plugin: PluginSummaryView;
}) {
  const app = useAppCover(hostClient, plugin);
  return <AppCoverMark app={app} className={className} />;
}

export function AppCoverMark({
  app: { cover, image, onError, paint },
  className,
}: {
  readonly app: ReturnType<typeof useAppCover>;
  readonly className: string;
}) {
  return (
    <span
      aria-hidden
      className={`app-cover ${className}`}
      style={{
        backgroundColor: image ? "var(--favicon-backing)" : paint.surface,
        color: paint.ink,
      }}
    >
      {image ? (
        <img alt="" decoding="async" draggable={false} onError={onError} src={image} />
      ) : "icon" in cover ? (
        <IconGlyph icon={cover.icon} />
      ) : (
        cover.initials
      )}
    </span>
  );
}
