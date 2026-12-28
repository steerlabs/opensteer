import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { AttachmentIdSchema, RunIdSchema } from "@opensteer/core";
import type { HostClient } from "../host/client.js";
import type { AssetVariant, AssetSource } from "@opensteer/protocol";
import type { AssetImage } from "../host/asset-urls.js";

export const TranscriptImageContext = createContext<{
  client: HostClient;
  threadId: string | null;
  enabled?: boolean;
} | null>(null);
export const TranscriptRunContext = createContext<string | null>(null);

/** Keep every operation on the same file, from the thumbnail to Open and Save. */
export function useTranscriptRun() {
  const id = useContext(TranscriptRunContext);
  const context = useContext(TranscriptImageContext);
  const runId =
    context?.client.getSnapshot().transcriptMediaAvailable && id
      ? RunIdSchema.safeParse(id).data
      : undefined;
  return useMemo(() => (runId ? { runId } : {}), [runId]);
}
const hasTranscriptMedia = (client: HostClient) =>
  client.getSnapshot().transcriptMediaAvailable === true;
const hasTranscriptImages = (client: HostClient) =>
  client.getSnapshot().agentImagesAvailable === true;

function useTranscriptCapability(read: (client: HostClient) => boolean): boolean {
  const client = useContext(TranscriptImageContext)?.client;
  const subscribe = useCallback(
    (listener: () => void) =>
      typeof client?.subscribe === "function" ? client.subscribe(listener) : () => {},
    [client],
  );
  const get = useCallback(() => (client ? read(client) : false), [client, read]);
  return useSyncExternalStore(subscribe, get, get);
}

export function useTranscriptMedia(): boolean {
  return useTranscriptCapability(hasTranscriptMedia);
}
export function useTranscriptImages(): boolean {
  return useTranscriptCapability(hasTranscriptImages);
}
export function useAssetImage(
  source: AssetSource | string,
  variant: AssetVariant = "preview",
  options: { readonly enabled?: boolean } = {},
) {
  const run = useTranscriptRun();
  const runId =
    typeof source === "string" ? run.runId : source.kind === "path" ? source.runId : undefined;
  const context = useContext(TranscriptImageContext);
  const client = context?.client;
  const threadId = context?.threadId ?? null;
  const subscribeOwner = useCallback(
    (listener: () => void) => client?.subscribe(listener) ?? (() => {}),
    [client],
  );
  const readOwner = useMemo(() => {
    let held:
      | {
          deploymentId: string | null | undefined;
          userId: string | undefined;
          sessionId: string | null | undefined;
          session: string | undefined;
        }
      | undefined;
    return () => {
      const snapshot = client?.getSnapshot();
      if (
        !held ||
        held.deploymentId !== snapshot?.deploymentId ||
        held.userId !== snapshot?.user?.id ||
        held.sessionId !== snapshot?.sessionId ||
        held.session !== snapshot?.session
      )
        held = {
          deploymentId: snapshot?.deploymentId,
          userId: snapshot?.user?.id,
          sessionId: snapshot?.sessionId,
          session: snapshot?.session,
        };
      return held;
    };
  }, [client]);
  const owner = useSyncExternalStore(subscribeOwner, readOwner, readOwner);
  const readImages = useCallback((): "available" | "none" | "unknown" => {
    const snapshot = client?.getSnapshot();
    if (snapshot?.agentImagesAvailable !== undefined)
      return snapshot.agentImagesAvailable ? "available" : "none";
    return snapshot?.connection === "offline" ? "none" : "unknown";
  }, [client]);
  const images = useSyncExternalStore(subscribeOwner, readImages, readImages);
  const kind = typeof source === "string" ? "path" : source.kind;
  // Saved tasks are on the page before the Host has said who it is. An attachment is asked for
  // then: its id says nothing, and the Host admits each request by itself. A path tells of the
  // person's computer and waits.
  const early = images === "unknown" && kind === "attachment";
  const deploymentId =
    owner.session === "authenticated" && (images === "available" || early)
      ? (owner.deploymentId ?? null)
      : null;
  const store = client?.assetUrls;
  const enabled = options.enabled !== false && context?.enabled !== false;
  const identity =
    typeof source === "string"
      ? source
      : source.kind === "path"
        ? source.path
        : source.kind === "transcript-image"
          ? source.imageId
          : source.attachmentId;
  const fileSource = useMemo<AssetSource>(
    () =>
      kind === "path"
        ? { kind, path: identity, ...(runId ? { runId } : {}) }
        : kind === "transcript-image"
          ? { kind, imageId: identity }
          : { kind, attachmentId: AttachmentIdSchema.parse(identity) },
    [kind, identity, runId],
  );
  const stateKey = useMemo(() => ({}), [owner, threadId, fileSource, variant, enabled]);
  const [state, setState] = useState<{
    key: typeof stateKey;
    image: AssetImage | null;
    failed: boolean;
    updateRequired: boolean;
    offline?: boolean;
  }>({
    key: stateKey,
    image: null,
    failed: false,
    updateRequired: false,
  });
  const controller = useRef<AbortController | null>(null);
  const askedEarly = useRef(early);
  const askAgain = useRef<(() => void) | null>(null);
  useEffect(() => {
    const current = new AbortController();
    controller.current = current;
    let generation = 0;
    let found = false;
    const load = () => {
      const version = ++generation;
      if (enabled && store && deploymentId)
        void store
          .imageResult(deploymentId, threadId, fileSource, variant, { signal: current.signal })
          .then(
            (result) => {
              const image = result.status === "ok" ? result : null;
              // Nothing is missing before the Host has said who it is.
              if (!image && askedEarly.current) return;
              found = image !== null;
              const offline = result.status === "unavailable" && result.offline === true;
              const updateRequired =
                result.status === "unavailable" && result.updateRequired === true;
              if (!current.signal.aborted && version === generation)
                setState((previous) =>
                  previous.key === stateKey &&
                  previous.image?.source === image?.source &&
                  previous.failed === (image === null) &&
                  previous.offline === offline &&
                  previous.updateRequired === updateRequired
                    ? previous
                    : { key: stateKey, image, failed: image === null, updateRequired, offline },
                );
            },
            () => {
              if (!current.signal.aborted && version === generation && !askedEarly.current)
                setState({ key: stateKey, image: null, failed: true, updateRequired: false });
            },
          );
    };
    askAgain.current = () => {
      if (!found && enabled && store && deploymentId)
        void store
          .get(deploymentId, threadId, fileSource, variant, true, { signal: current.signal })
          .then(load, load);
    };
    setState({ key: stateKey, image: null, failed: false, updateRequired: false });
    const release =
      enabled && store && deploymentId
        ? store.subscribeImage(deploymentId, threadId, fileSource, variant, load)
        : undefined;
    load();
    if (enabled && store && deploymentId)
      store.confirm(deploymentId, threadId, fileSource, variant, { signal: current.signal });
    return () => {
      current.abort();
      release?.();
    };
  }, [store, deploymentId, threadId, fileSource, variant, enabled, stateKey]);
  useEffect(() => {
    if (early || !askedEarly.current) return;
    askedEarly.current = false;
    askAgain.current?.();
  }, [early]);
  const [retry, setRetry] = useState(0);
  return {
    retry,
    image: state.key === stateKey ? state.image : null,
    failed: state.key === stateKey && state.failed,
    updateRequired: state.key === stateKey && state.updateRequired,
    offline: state.key === stateKey && state.offline === true,
    available: !!(deploymentId && store),
    /** The Host makes no images for this page, or does not answer. */
    unsupported: images === "none",
    deploymentId,
    reload: () => {
      const current = controller.current;
      if (enabled && store && deploymentId && current && !current.signal.aborted)
        void store.get(deploymentId, threadId, fileSource, variant, true, {
          signal: current.signal,
        });
    },
    onError: () => {
      const current = controller.current;
      if (enabled && store && deploymentId && current && !current.signal.aborted)
        void store
          .loadFailed(deploymentId, threadId, fileSource, variant, { signal: current.signal })
          .then((retried) => {
            if (current.signal.aborted) return;
            if (!retried)
              setState({ key: stateKey, image: null, failed: true, updateRequired: false });
            else setRetry((value) => value + 1);
          });
    },
  };
}
