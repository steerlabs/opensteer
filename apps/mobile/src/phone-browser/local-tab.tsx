import { presentClientIssue } from "@opensteer/client/feedback";
import { classifyClientFailure } from "@opensteer/client/connections";
import { TabIdSchema } from "@opensteer/core";
import { useCallback, useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import {
  bindLocalTabPreviewRef,
  rememberLocalTabPreview,
  type HostClient,
} from "@opensteer/client/host";
import { useBrowserFeedState } from "../browser/browser-stream.js";
import type { PagePresence } from "../ui/page-presence.js";
import type { PhoneBrowserManager, PhonePresentationAdmission } from "./manager.js";
import { usePhoneTabPresentation } from "./presentation.js";
import { PhoneBrowserTabHost } from "./tab-host.js";

/**
 * This phone's own tab, drawn by its own browser once the Host admits this
 * screen's viewer. The viewer and the page stay for as long as the screen is on
 * its stack in the foreground: a sheet or a screen over it only takes input
 * away, and the native host parks and returns the page as it leaves and
 * rejoins the window, so showing it again needs nothing of the Host.
 *
 * It never opens the tab itself: the screen's viewer (`useTabViewer`) is the
 * one Open of a tab, so the Host hears one ask, never two racing. Once drawn,
 * the page stays drawn while the Host's admission comes and goes — a reconnect,
 * or a while offline that this phone covers — and only the app leaving takes it.
 */
export function LocalPhoneTab(props: {
  readonly presence: PagePresence;
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  readonly manager: PhoneBrowserManager;
  readonly admission: PhonePresentationAdmission;
  readonly status: (message: string) => ReactNode;
}) {
  const { deploymentId, hostClient, manager, admission, status } = props;
  const { held, shown } = props.presence;
  const [ready, setReady] = useState<PhonePresentationAdmission | null>(null);
  const feed = useBrowserFeedState(
    hostClient,
    ready?.sessionId ?? admission.sessionId,
    admission.surfaceId,
  );
  const presentation = usePhoneTabPresentation(manager, admission.surfaceId);
  // Offline and still browsed here: the page needs nothing of the Host to be drawn.
  const covered = presentation?.live === true && presentation.offlineStanding === "offline-covered";
  // Only a failure of this tab itself; a lost connection is the shell's to say.
  const [failed, setFailed] = useState(false);
  const fail = useCallback((error: unknown): void => {
    if (ownsFailure(error)) setFailed(true);
  }, []);
  // While the page is drawn the phone's visible slot is its own, so waking it
  // takes no agent's covered slot.
  useLayoutEffect(() => {
    if (!shown) return;
    return manager.markLocalPresentation(admission.surfaceId);
  }, [shown, manager, admission.surfaceId]);
  // Local-first write-through: snap a lightweight preview when the person leaves or opens Tabs
  // over a live local WebView tab, paint it locally at 0 ms, and upload to the Host in background.
  useEffect(() => {
    if (!ready || !props.presence.interactive) return;
    return () => {
      if (!manager.captureLocalPreview || typeof hostClient.getSnapshot !== "function") return;
      const parsedTabId = TabIdSchema.safeParse(admission.surfaceId);
      if (!parsedTabId.success) return;
      const tabId = parsedTabId.data;
      const surfaceId = admission.surfaceId;
      const tab = hostClient.getSnapshot().tabs.get(tabId);
      // Only a page with a known profile is ever pictured: never a Guest tab, and never a tab
      // whose row this phone does not hold.
      if (tab?.kind !== "page" || !tab.profile) return;
      const profileId = tab.profile.profileId;
      // The Host row's generation when it says one: a delayed upload against a reopened tab is
      // dropped here and refused by the Host.
      const rowGeneration = tabRowGeneration(tab);
      let origin: string | null = null;
      if (tab.url) {
        try {
          origin = new URL(tab.url).origin;
        } catch {
          origin = null;
        }
      }
      void manager.captureLocalPreview(surfaceId).then((shot) => {
        if (!shot) return;
        // The picture is kept only for the very page it was taken of: the same tab, under the
        // same profile, and the same live document on this deployment.
        const stillCurrent = (): boolean => {
          const now = hostClient.getSnapshot().tabs.get(tabId);
          if (now?.kind !== "page" || now.profile?.profileId !== profileId) return false;
          if (tabRowGeneration(now) !== rowGeneration) return false;
          if (shot.deploymentId !== undefined && shot.deploymentId !== deploymentId) return false;
          return (
            manager.isPreviewCurrent?.({
              deploymentId,
              surfaceId,
              generation: shot.generation,
              documentId: shot.documentId,
            }) !== false
          );
        };
        if (!stillCurrent()) return;
        rememberLocalTabPreview(hostClient, surfaceId, {
          uri: shot.uri,
          width: shot.width,
          height: shot.height,
          origin,
        });
        void hostClient
          .uploadTabPreview?.(
            surfaceId,
            shot.bytes,
            "image/jpeg",
            ...(rowGeneration === undefined ? [] : [{ generation: rowGeneration }]),
          )
          .then((preview) => {
            if (preview && stillCurrent()) bindLocalTabPreviewRef(hostClient, surfaceId, preview);
          })
          .catch(() => undefined);
      });
    };
  }, [admission.surfaceId, deploymentId, hostClient, manager, props.presence.interactive, ready]);
  // The page this phone holds for the tab, taken once the screen is shown and kept while it is
  // held: off screen a page keeps what it has and wakes nothing.
  useLayoutEffect(() => {
    if (!held) {
      setFailed(false);
      setReady(null);
      return;
    }
    if (!shown) return;
    const current = manager.localPresentation(deploymentId, admission.surfaceId);
    // Said as a fact about the tab: this phone no longer holds it.
    setFailed(current === null);
    setReady((previous) =>
      previous !== null &&
      current !== null &&
      previous.sessionId === current.sessionId &&
      previous.surfaceId === current.surfaceId
        ? previous
        : current,
    );
  }, [deploymentId, held, manager, admission.sessionId, admission.surfaceId, shown]);
  // Drawn once the Host admits this screen's viewer, or straight away while this phone covers
  // for an absent Host; from then on a brief loss of admission never takes the page away.
  const [drawn, setDrawn] = useState(false);
  const admitted = feed.admitted === true;
  useLayoutEffect(() => {
    if (!held || ready === null) setDrawn(false);
    else if (admitted || covered) setDrawn(true);
  }, [admitted, covered, held, ready]);
  useLayoutEffect(() => {
    if (!held || !ready) return;
    try {
      return hostClient.retainBrowserViewer(ready.sessionId, ready.surfaceId, { asleep: true });
    } catch (error) {
      fail(error);
    }
    return;
  }, [fail, held, hostClient, ready]);
  // Said as a fact about the tab; why it couldn't open is the connection's to say.
  if (failed) return status("This tab could not open.");
  if (!held || !ready || !(drawn || admitted || covered))
    return status(feed.error ? presentClientIssue(feed.error).title : "Opening…");
  return (
    <PhoneBrowserTabHost style={{ flex: 1 }} manager={manager} admission={ready} onError={fail} />
  );
}

function ownsFailure(error: unknown): boolean {
  const { kind } = classifyClientFailure(error);
  return kind !== "transport" && kind !== "session" && kind !== "cancelled" && kind !== "service";
}

/** The Host tab row's generation, when the row carries one. */
function tabRowGeneration(tab: object): number | undefined {
  const generation = (tab as { readonly generation?: unknown }).generation;
  return typeof generation === "number" && Number.isSafeInteger(generation) && generation >= 1
    ? generation
    : undefined;
}
