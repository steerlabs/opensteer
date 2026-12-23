import { hostsDeployment } from "@opensteer/client/computers";
import {
  passwordsOfferLine,
  passwordsSuggestionKey,
  type HostSnapshot,
  type PasswordsSetupOffer,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import { useSyncExternalStore, type ReactNode } from "react";
import { useMobileClient } from "../ui/mobile-client-context.js";
import { AppText } from "../ui/primitives.js";
import { ComposerNotice } from "./composer-notice.js";

/**
 * The quiet offer of Opensteer Passwords after a sign-in found it lacking.
 * Passwords lives on the Mac, so the phone only says where; the Host wakes the
 * agent once the login exists.
 */
export function PasswordsSuggestion(props: {
  readonly deploymentId: string;
  readonly hostClient: Parameters<typeof useHostSelector>[0];
  readonly offer: PasswordsSetupOffer;
  readonly userId: string;
}): ReactNode {
  const homeName = useHostSelector(props.hostClient, selectHomeName);
  const dismissals = useMobileClient().usageNotices;
  const dismissed = useSyncExternalStore(
    dismissals.subscribe,
    dismissals.getSnapshot,
    dismissals.getSnapshot,
  );
  const key = passwordsSuggestionKey(props.deploymentId, props.userId);
  if (dismissed === null || dismissed.has(key)) return null;
  const line = passwordsOfferLine({
    card: props.offer.credential === "card",
    computer: homeName ?? "your Mac",
    need: props.offer.need,
    site: props.offer.site,
  });
  return (
    <ComposerNotice icon="key" onClose={() => dismissals.dismiss(key)}>
      {line.before}
      <AppText role="caption">{line.name}</AppText>
      {line.after}
    </ComposerNotice>
  );
}

function selectHomeName(snapshot: HostSnapshot): string | null {
  return snapshot.machines.find(hostsDeployment)?.name ?? null;
}
