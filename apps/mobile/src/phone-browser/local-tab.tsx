import { TabIdSchema } from "@opensteer/core";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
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
  readonly preview: PhoneTabPresentation | null;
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

function previewPage(page: PhoneTabPresentation | null): PhoneTabPresentation | null {
  return page?.documentId &&
    page.profileId &&
    !page.isGuest &&
    !page.loading &&
    !page.pendingUrl &&
    !page.navigationFailed &&
    !page.navigationError &&
    !page.dialog &&
    /^https?:\/\//u.test(page.url)
    ? page
    : null;
}

function samePage(left: PhoneTabPresentation | null, right: PhoneTabPresentation | null): boolean {
  return (
    left === right ||
    (!!left &&
      !!right &&
      left.surfaceId === right.surfaceId &&
      left.nativeGeneration === right.nativeGeneration &&
      left.documentId === right.documentId &&
      left.profileId === right.profileId &&
      left.url === right.url)
  );
}

function sameLocalTabSlice(left: LocalTabSlice, right: LocalTabSlice): boolean {
  return (
    left.mount === right.mount &&
    samePage(left.preview, right.preview) &&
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
      preview: presentation?.mount && presentation.live ? previewPage(presentation) : null,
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
  const latest = useRef<{ page: PhoneTabPresentation; at: number; pending: boolean } | null>(null);
  const page = slice.preview;
  useLayoutEffect(() => {
    if (
      !props.presence.interactive ||
      !ready?.bindingId ||
      !page ||
      !manager.captureLocalPreview ||
      typeof hostClient.getSnapshot !== "function"
    )
      return;
    const { surfaceId } = ready;
    const parsed = TabIdSchema.safeParse(surfaceId);
    if (!parsed.success) return;
    const tabId = parsed.data;
    let address: URL;
    try {
      address = new URL(page.url);
    } catch {
      return;
    }
    const currentRow = () => {
      const snapshot = hostClient.getSnapshot();
      const row = snapshot.tabs.get(tabId);
      if (
        snapshot.deploymentId !== deploymentId ||
        snapshot.session !== "authenticated" ||
        row?.kind !== "page" ||
        row.state === "unavailable" ||
        row.unavailableCode ||
        row.loading ||
        row.pendingUrl ||
        row.navigationError ||
        !row.url ||
        row.profile?.profileId !== page.profileId ||
        !sameAdmission(ready, manager.localPresentation(deploymentId, surfaceId)) ||
        !samePage(page, previewPage(manager.getTabPresentation(surfaceId)))
      )
        return null;
      try {
        return new URL(row.url).href === address.href ? row : null;
      } catch {
        return null;
      }
    };
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const capture = async (retry: boolean) => {
      // Only start on the live page. An upload may finish after this same document was parked.
      if (!manager.getTabPresentation(surfaceId)?.mount) return;
      const row = currentRow();
      if (!row) {
        // The Host can still be publishing the URL of a locally committed navigation.
        if (active && retry) timer = setTimeout(take, 800);
        return;
      }
      const previous = latest.current;
      if (
        previous &&
        samePage(previous.page, page) &&
        (previous.pending || Date.now() - previous.at < 3000)
      )
        return;
      const request = { page, at: Date.now(), pending: true };
      latest.current = request;
      const rowGeneration = tabRowGeneration(row);
      const shot = await manager.captureLocalPreview(surfaceId).catch(() => null);
      request.pending = false;
      if (
        !shot ||
        shot.deploymentId !== deploymentId ||
        shot.generation !== page.nativeGeneration ||
        shot.documentId !== page.documentId
      ) {
        if (latest.current === request) {
          latest.current = null;
          // The native snapshot slot is shared with media. Retry a busy slot only once.
          if (!shot && active && retry) timer = setTimeout(take, 800);
        }
        return;
      }
      const stillCurrent = () => {
        const now = currentRow();
        return (
          latest.current === request &&
          now &&
          tabRowGeneration(now) === rowGeneration &&
          manager.isPreviewCurrent({
            deploymentId,
            surfaceId,
            generation: shot.generation,
            documentId: shot.documentId,
          })
        );
      };
      if (!stillCurrent()) return;
      rememberLocalTabPreview(hostClient, surfaceId, {
        uri: shot.uri,
        width: shot.width,
        height: shot.height,
        origin: address.origin,
      });
      const preview = await hostClient.uploadTabPreview?.(
        surfaceId,
        shot.bytes,
        "image/jpeg",
        ...(rowGeneration === undefined ? [] : [{ generation: rowGeneration }]),
      );
      if (preview && stillCurrent()) bindLocalTabPreviewRef(hostClient, surfaceId, preview);
    };
    // Give the committed page a chance to paint while its WebView is still attached. A quick
    // exit or a later scroll gets a fresh attempt before the host's passive cleanup parks it.
    const take = (retry = false) => {
      void capture(retry).catch(() => undefined);
    };
    timer = setTimeout(() => take(true), 400);
    return () => {
      active = false;
      clearTimeout(timer);
      take();
    };
  }, [deploymentId, hostClient, manager, page, props.presence.interactive, ready]);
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
