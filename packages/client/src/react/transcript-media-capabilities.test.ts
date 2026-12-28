// @vitest-environment happy-dom
import { createId } from "@opensteer/core";
import { act, createElement, memo } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HostClient, HostSnapshot } from "../host/client.js";
import {
  TranscriptImageContext,
  useTranscriptImages,
  useTranscriptMedia,
} from "./use-asset-image.js";

let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it("updates memoized transcript image and media hooks once Home capabilities arrive", async () => {
  const listeners = new Set<() => void>();
  let snapshot: Pick<HostSnapshot, "agentImagesAvailable" | "transcriptMediaAvailable"> = {
    agentImagesAvailable: undefined,
    transcriptMediaAvailable: false,
  };
  const client = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  } as unknown as HostClient;

  const scope = { client, threadId: createId("thread") };
  let renders = 0;
  let observed = { images: false, media: false };

  const CachedReply = memo(function CachedReply() {
    renders += 1;
    observed = {
      images: useTranscriptImages(),
      media: useTranscriptMedia(),
    };
    return null;
  });

  await act(async () =>
    root.render(
      createElement(TranscriptImageContext.Provider, { value: scope }, createElement(CachedReply)),
    ),
  );
  expect(observed).toEqual({ images: false, media: false });
  expect(renders).toBe(1);

  // Unrelated snapshot ticks while capabilities stay false do not re-render.
  await act(async () => {
    snapshot = { agentImagesAvailable: undefined, transcriptMediaAvailable: false };
    for (const listener of listeners) listener();
  });
  expect(renders).toBe(1);

  // Capabilities arrive from Home without replacing the memoized context or reply props.
  await act(async () => {
    snapshot = { agentImagesAvailable: true, transcriptMediaAvailable: true };
    for (const listener of listeners) listener();
  });
  expect(observed).toEqual({ images: true, media: true });
  expect(renders).toBe(2);

  // Further unrelated ticks after capabilities are ready do not re-render either.
  await act(async () => {
    for (const listener of listeners) listener();
  });
  expect(renders).toBe(2);
});

it("follows capability state across Home switches and clients without subscribe", async () => {
  const staticClient = {
    getSnapshot: () => ({ agentImagesAvailable: true, transcriptMediaAvailable: true }),
  } as unknown as HostClient;
  const limitedClient = {
    getSnapshot: () => ({ agentImagesAvailable: false, transcriptMediaAvailable: false }),
    subscribe: () => () => {},
  } as unknown as HostClient;

  let observed = { images: false, media: false };
  function Probe() {
    observed = {
      images: useTranscriptImages(),
      media: useTranscriptMedia(),
    };
    return null;
  }

  await act(async () =>
    root.render(
      createElement(
        TranscriptImageContext.Provider,
        { value: { client: staticClient, threadId: createId("thread") } },
        createElement(Probe),
      ),
    ),
  );
  expect(observed).toEqual({ images: true, media: true });

  await act(async () =>
    root.render(
      createElement(
        TranscriptImageContext.Provider,
        { value: { client: limitedClient, threadId: createId("thread") } },
        createElement(Probe),
      ),
    ),
  );
  expect(observed).toEqual({ images: false, media: false });
});
