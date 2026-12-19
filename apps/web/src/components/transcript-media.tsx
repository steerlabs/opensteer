import { useEffect, useRef, useState } from "react";
import { useAssetImage } from "@opensteer/client/react";
import type { FileSource } from "@opensteer/protocol";
import { useNearViewport } from "./use-near-viewport.js";

export function TranscriptMedia({
  source,
  title,
  revision,
  onStale,
}: {
  source: FileSource | string;
  title: string;
  revision?: string;
  onStale?: () => void;
}) {
  const container = useRef<HTMLSpanElement>(null);
  const near = useNearViewport(container);
  const {
    image: media,
    failed,
    offline,
    updateRequired,
    onError,
    retry,
    reload,
  } = useAssetImage(source, "media", { enabled: near });
  const playback = useRef<{ revision: string; time: number; playing: boolean } | null>(null);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if (!document.fullscreenEnabled) return;
    const changed = () => setExpanded(document.fullscreenElement === container.current);
    document.addEventListener("fullscreenchange", changed);
    return () => document.removeEventListener("fullscreenchange", changed);
  }, []);
  const playerEvents = {
    onTimeUpdate: ({ currentTarget: player }: React.SyntheticEvent<HTMLMediaElement>) => {
      if (!media || player.error || player.readyState === 0) return;
      playback.current = {
        revision: media.revision,
        time: player.currentTime,
        playing: !player.paused,
      };
    },
    onLoadedMetadata: ({ currentTarget: player }: React.SyntheticEvent<HTMLMediaElement>) => {
      const last = playback.current;
      if (!last || last.revision !== media?.revision || !last.time) return;
      player.currentTime = last.time;
      if (last.playing) void player.play().catch(() => undefined);
    },
    onError,
  };
  return (
    <span className="transcript-media" ref={container}>
      {failed || (revision && media && revision !== media.revision) ? (
        <button type="button" onClick={onStale && media ? onStale : reload}>
          {offline ? "Computer offline. " : ""}
          {updateRequired
            ? "Update Opensteer on the computer holding this file."
            : "Reload " + title}
        </button>
      ) : !media ? (
        <span role="status">Loading {title}…</span>
      ) : media.mediaType.startsWith("audio/") ? (
        <audio
          key={retry}
          aria-label={title}
          src={media.source}
          controls
          preload="metadata"
          {...playerEvents}
        />
      ) : media.mediaType.startsWith("video/") ? (
        <video
          key={retry}
          aria-label={title}
          src={media.source}
          controls
          playsInline
          preload="metadata"
          {...playerEvents}
        />
      ) : (
        <>
          <iframe
            key={retry}
            title={title}
            src={media.source}
            height={540}
            referrerPolicy="no-referrer"
            onError={onError}
          />
          {document.fullscreenEnabled && (
            <span className="transcript-media__actions">
              <button
                type="button"
                onClick={() =>
                  document.fullscreenElement === container.current
                    ? void document.exitFullscreen()
                    : void container.current?.requestFullscreen()
                }
              >
                {expanded ? "Exit full screen" : "Full screen"}
              </button>
            </span>
          )}
        </>
      )}
    </span>
  );
}

export function ExternalImage({ url, alt }: { url: string; alt: string }) {
  const [approved, approve] = useState("");
  const host = URL.canParse(url) ? new URL(url) : null;
  if (!host || host.protocol !== "https:" || host.username || host.password)
    return <span>{alt || url}</span>;
  return approved === url ? (
    <img src={url} alt={alt} loading="lazy" referrerPolicy="no-referrer" />
  ) : (
    <button type="button" className="external-image" onClick={() => approve(url)}>
      Load {alt || "image"} from {host.hostname}
    </button>
  );
}
