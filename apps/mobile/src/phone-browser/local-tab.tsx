import { TabIdSchema } from "@opensteer/core";
import { useCallback, useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import {
  bindLocalTabPreviewRef,
  rememberLocalTabPreview,
  type HostClient,
} from "@opensteer/client/host";
import type { PagePresence } from "../ui/page-presence.js";
import type {
  PhoneBrowserManager,
  PhonePresentationAdmission,
  PhoneTabPresentation,
} from "./manager.js";
import { usePhoneTabSelector } from "./presentation.js";
import { PhoneBrowserTabHost } from "./tab-host.js";

interface LocalTabSlice {
  readonly mount: boolean;
  readonly isGuest: boolean;
  readonly admission: PhonePresentationAdmission | null;
}

function sameAdmission(
  left: PhonePresentationAdmission | null,
  right: PhonePresentationAdmission | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.sessionId === right.sessionId &&
    left.surfaceId === right.surfaceId &&
    left.runtimeId === right.runtimeId &&
    left.bindingId === right.bindingId &&
    left.targetControl === right.targetControl
  );
}

function sameLocalTabSlice(left: LocalTabSlice, right: LocalTabSlice): boolean {
  return (
    left.mount === right.mount &&
    left.isGuest === right.isGuest &&
    sameAdmission(left.admission, right.admission)
  );
}

/** The native view belongs to the route. The Host viewer only supplies shared metadata. */
export function LocalPhoneTab(props: {
  readonly presence: PagePresence;
  readonly connected: boolean;
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  readonly manager: PhoneBrowserManager;
  readonly admission: PhonePresentationAdmission;
  readonly status: (message: string, retry?: () => void) => ReactNode;
}) {
  const { deploymentId, hostClient, manager, admission, status } = props;
  const { held, shown } = props.presence;
  const selectSlice = useCallback(
    (presentation: PhoneTabPresentation | null): LocalTabSlice => ({
      mount: presentation?.mount === true,
      isGuest: presentation?.isGuest === true,
      admission: manager.localPresentation(deploymentId, admission.surfaceId),
    }),
    [admission.surfaceId, deploymentId, manager],
  );
  const slice = usePhoneTabSelector(manager, admission.surfaceId, selectSlice, sameLocalTabSlice);
  // Native metadata changes frequently. Keep the admission stable until its identity changes.
  const ready = useMemo(
    () => slice.admission,
    [
      slice.admission?.bindingId,
      slice.admission?.runtimeId,
      slice.admission?.sessionId,
      slice.admission?.surfaceId,
    ],
  );
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState<PhonePresentationAdmission | null>(null);
  const fail = useCallback(() => {
    if (manager.getTabPresentation(admission.surfaceId)?.mount !== true) setFailed(ready);
  }, [admission.surfaceId, manager, ready]);
  // While the page is drawn the phone's visible slot is its own, so waking it
  // takes no agent's covered slot.
  useLayoutEffect(() => {
    if (!shown || !ready) return;
    return manager.markLocalPresentation(admission.surfaceId);
  }, [shown, manager, admission.surfaceId, ready]);
  // Local-first write-through: snap a lightweight preview when the person leaves or opens Tabs
  // over a live local WebView tab, paint it locally at 0 ms, and upload to the Host in background.
  useEffect(() => {
    if (!ready || !props.presence.interactive || slice.isGuest) return;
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
  }, [
    admission.surfaceId,
    deploymentId,
    hostClient,
    manager,
    slice.isGuest,
    props.presence.interactive,
    ready,
  ]);
  useEffect(() => {
    if (!held || !ready || !props.connected) return;
    try {
      return hostClient.retainBrowserViewer(ready.sessionId, ready.surfaceId, { asleep: true });
    } catch {
      // A stale binding or a disconnect must never take a local page away.
      return;
    }
  }, [held, hostClient, props.connected, ready]);
  useLayoutEffect(() => {
    if (!shown || slice.mount) setFailed(null);
  }, [shown, slice.mount]);
  if (!ready) return status("This tab could not open.");
  return (
    <>
      <PhoneBrowserTabHost
        key={attempt}
        style={{ flex: 1 }}
        manager={manager}
        admission={ready}
        onError={fail}
      />
      {shown && failed === ready && !slice.mount
        ? status("This tab could not open.", () => {
            setFailed(null);
            setAttempt((value) => value + 1);
          })
        : null}
    </>
  );
}

/** The Host tab row's generation, when the row carries one. */
function tabRowGeneration(tab: object): number | undefined {
  const generation = (tab as { readonly generation?: unknown }).generation;
  return typeof generation === "number" && Number.isSafeInteger(generation) && generation >= 1
    ? generation
    : undefined;
}
