// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"enableIframePageLoading":true}}

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createId } from "@opensteer/core";
import { MockHostClient } from "@opensteer/client/mock";
import { rpcSuccess } from "@opensteer/protocol";
import { visualMediaType } from "@opensteer/shared/transcriptMedia";
import * as fileActions from "../file-actions.js";
import { PopUpProvider } from "../pop-up.js";
import { FileViewer } from "./file-viewer.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const frame = () => document.querySelector<HTMLIFrameElement>(".file-viewer iframe")!;
const press = (name: string) =>
  act(async () =>
    [...document.querySelectorAll<HTMLButtonElement>(".file-viewer button")]
      .find((button) => button.textContent === name || button.getAttribute("aria-label") === name)!
      .click(),
  );

it.each(["immediate", "deferred"])(
  "refreshes a recently renewed page address when Reload reopens the file (%s)",
  async (timing) => {
    vi.stubGlobal("IntersectionObserver", undefined);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.spyOn(fileActions, "saveFile").mockImplementation(() => undefined);
    const client = new MockHostClient({ latencyMs: 0 });
    const snapshot = {
      ...client.getSnapshot(),
      transcriptMediaAvailable: true,
      agentImagesAvailable: true,
    };
    vi.spyOn(client, "getSnapshot").mockReturnValue(snapshot);
    const threadId = createId("thread");
    const source = { kind: "path", path: "flyer.html" } as const;
    let day = 17;
    let address = 0;
    const refreshed = Promise.withResolvers<void>();
    const text = () => `<h1>Book swap on January ${day}</h1>`;
    const revision = () => `r${day}`;
    const open = vi.spyOn(client.transcriptFiles, "open").mockImplementation(async () => ({
      status: "ok",
      resource: { kind: "home", key: source.path, revision: revision() },
      name: source.path,
      sizeBytes: text().length,
      mediaType: "text/html",
      preview: { kind: "text", text: text(), truncated: false },
    }));
    vi.spyOn(client.transcriptFiles, "whole").mockImplementation(async (_, file) =>
      file.resource.revision === revision()
        ? { status: "ok", bytes: new Blob([text()]) }
        : { status: "unavailable" },
    );
    Object.assign(client.rpc, {
      "asset.urls": async () => {
        if (address === 2) await refreshed.promise;
        return rpcSuccess({
          assets: [
            {
              status: "ok",
              revision: revision(),
              url: `/media/${++address}/flyer.html`,
              expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
              mediaType: visualMediaType,
              width: null,
              height: null,
            },
          ],
        });
      },
    } satisfies Pick<typeof client.rpc, "asset.urls">);
    // Exercise the real address cache and subscriptions without loading a remote document.
    const imageResult = client.assetUrls.imageResult.bind(client.assetUrls);
    vi.spyOn(client.assetUrls, "imageResult").mockImplementation(async (...args) => {
      const image = await imageResult(...args);
      return image.status === "ok"
        ? { ...image, source: `about:blank#${image.revision}${image.url}` }
        : image;
    });
    const root = createRoot(document.createElement("div"));
    onTestFinished(() => {
      act(() => root.unmount());
      client.dispose();
    });
    await act(async () =>
      root.render(
        <PopUpProvider>
          <FileViewer
            client={client}
            threadId={threadId}
            input={{ source }}
            onClose={() => undefined}
          />
        </PopUpProvider>,
      ),
    );

    const first = frame();
    expect(first.getAttribute("src")).toContain("about:blank#r17/");
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: first.contentWindow,
          origin: "null",
          data: { type: "visual-height", height: 480 },
        }),
      );
    });
    await act(async () => {
      await client.assetUrls.get(snapshot.deploymentId!, threadId, source, "media", true);
    });
    expect(frame()).toBe(first);
    expect(address).toBe(2);

    // Download reopens the edited file while the address still names the old revision.
    day = 18;
    await press("Download");
    expect(frame()).toBeNull();
    expect(open).toHaveBeenCalledTimes(2);
    vi.setSystemTime(Date.now() + 500);
    const current = await open.mock.results[1]!.value;
    const pending = Promise.withResolvers<typeof current>();
    if (timing === "deferred") open.mockReturnValueOnce(pending.promise);
    await press("Reload flyer.html");
    expect(open).toHaveBeenCalledTimes(3);
    expect(frame()).toBeNull();
    if (timing === "deferred") {
      expect(document.querySelector('[aria-label="Loading file"]')).not.toBeNull();
      await act(async () => pending.resolve(current));
    }
    await act(async () => refreshed.resolve());
    expect(address).toBe(3);
    expect(frame()?.getAttribute("src")).toBe("about:blank#r18/media/3/flyer.html");
    await press("Show code");
    expect(document.querySelector(".file-line__text")?.textContent).toBe(text());
    expect(open).toHaveBeenCalledTimes(3);
  },
);
