import type { EnvironmentSummary, HostClient } from "@opensteer/client/host";
import { useCloudAiAway } from "@opensteer/client/react";
import { desktopBridge } from "../../../desktop/desktop-bridge.js";

/** Why nobody can sign in to an AI on a Cloud Computer right now, and the way to wake it. */
export function CloudAiAway({
  className = "settings-footnote",
  client,
  environment,
}: {
  readonly className?: string;
  readonly client: HostClient;
  readonly environment: EnvironmentSummary | null;
}) {
  const away = useCloudAiAway(client, environment, desktopBridge() === null);
  if (!away) return null;
  return (
    <p className={className} role="status">
      {away.text}{" "}
      {away.action ? (
        <button className="link-btn" onClick={away.action.run} type="button">
          {away.action.label}
        </button>
      ) : null}
    </p>
  );
}
