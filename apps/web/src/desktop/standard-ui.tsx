import { useEffect } from "react";
import type { OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { StartupFailure } from "../components/onboarding-card.js";
import { useToast } from "../components/toast.js";
import { onStandardUiOffer, openStandardUi } from "./desktop-bridge.js";

/**
 * In the Home's own UI, what only Opensteer's own UI does is offered there,
 * at the same place, instead of failing.
 */
export function StandardUiOffer({
  bridge,
}: {
  readonly bridge: Pick<OpensteerDesktopBridge, "openStandardUi">;
}) {
  const toast = useToast();
  useEffect(
    () =>
      onStandardUiOffer((path) =>
        toast.success("Standard Opensteer does this.", {
          label: "Open in Standard Opensteer",
          run: () => void openStandardUi(bridge, path).catch(() => undefined),
        }),
      ),
    [bridge, toast],
  );
  return null;
}

/** A screen of Opensteer's own — places, sign-in, setup — reached from the Home's own UI. */
export function StandardUiScreen({
  bridge,
}: {
  readonly bridge: Pick<OpensteerDesktopBridge, "openStandardUi">;
}) {
  return (
    <StartupFailure
      bare
      description="Choosing a place, signing in and setting this computer up happen in Standard Opensteer."
      onRetry={() => void openStandardUi(bridge).catch(() => undefined)}
      retryLabel="Open in Standard Opensteer"
      title="This is part of Standard Opensteer"
    />
  );
}
