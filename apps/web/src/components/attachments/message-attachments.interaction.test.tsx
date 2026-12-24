// @vitest-environment happy-dom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { createId } from "@opensteer/core";
import { HttpHostClient, type HostSnapshot } from "@opensteer/client/host";
import { TranscriptImageContext } from "@opensteer/client/react";
import { afterEach, expect, it, vi } from "vitest";
import { AssetImage } from "../asset-image.js";
import { MessageAttachments, TranscriptHostClientContext } from "./message-attachments.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type AssetUrls = HttpHostClient["rpc"]["asset.urls"];
type Answer = "photo" | "unavailable" | "no line";

/** What the page knows of the Host: nothing yet, what it can do, or that it does not answer. */
const unanswered = { agentImagesAvailable: undefined, connection: "connecting" } as const;
const answered = { agentImagesAvailable: true, connection: "connected" } as const;
const older = { agentImagesAvailable: false, connection: "connected" } as const;
const offline = { agentImagesAvailable: undefined, connection: "offline" } as const;

/** One message with a photo, or one picture by its path, on a page that knows `host`. */
async function show(
  host: Partial<HostSnapshot>,
  first: Answer,
  { picture = "photo", sizeBytes = 5_000_000 } = {},
) {
  vi.stubGlobal("IntersectionObserver", undefined);
  const client = new HttpHostClient({ baseUrl: "http://127.0.0.1" });
  let snapshot: HostSnapshot = {
    ...client.getSnapshot(),
    deploymentId: createId("deployment"),
    session: "authenticated",
    ...host,
  };
  const listeners = new Set<() => void>();
  vi.spyOn(client, "getSnapshot").mockImplementation(() => snapshot);
  vi.spyOn(client, "subscribe").mockImplementation((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  let answer = first;
  const asked = vi.fn<AssetUrls>(async () => {
    if (answer === "no line") throw new TypeError("Failed to fetch");
    return {
      ok: true,
      data: {
        assets: [
          answer === "photo"
            ? {
                status: "ok",
                url: "/media/token/beach.jpg",
                expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
                revision: "r1",
                mediaType: "image/webp",
                width: 1280,
                height: 960,
              }
            : { status: "unavailable", reason: "missing" },
        ],
      },
    };
  });
  Object.defineProperty(client.rpc, "asset.urls", { value: asked });
  const original = vi.spyOn(client, "readAttachment").mockResolvedValue(new Blob(["photo"]));
  const attachmentId = createId("attachment");
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  cleanup.push(
    () => client.dispose(),
    () => node.remove(),
    () => act(() => root.unmount()),
  );
  const attachment = {
    type: "artifact" as const,
    artifactId: attachmentId,
    mediaType: "image/jpeg",
    name: "beach.jpg",
    sizeBytes,
  };
  await act(async () =>
    root.render(
      <TranscriptHostClientContext value={client}>
        <TranscriptImageContext value={{ client, threadId: null }}>
          {picture === "path" ? (
            <AssetImage path="/home/person/plan.png" />
          ) : (
            <MessageAttachments attachments={[attachment]} />
          )}
        </TranscriptImageContext>
      </TranscriptHostClientContext>,
    ),
  );
  return {
    asked,
    attachmentId,
    /** The Host says what it can do, or stops answering; from now on it gives `next`. */
    learn: (change: Partial<HostSnapshot>, next: Answer = answer) =>
      act(async () => {
        answer = next;
        snapshot = { ...snapshot, ...change };
        for (const listener of listeners) listener();
      }),
    node,
    original,
    source: () => node.querySelector("img")?.getAttribute("src"),
  };
}
const smaller = "http://127.0.0.1/media/token/beach.jpg";

it("shows a photo at the size of the page and leaves the original where it is", async () => {
  const { asked, attachmentId, original, source } = await show(answered, "photo");
  expect(source()).toBe(smaller);
  // One address for it, whichever task or list shows it.
  expect(asked.mock.calls.map(([input]) => input)).toEqual([
    { assets: [{ source: { kind: "attachment", attachmentId }, variant: "preview" }] },
  ]);
  expect(original).not.toHaveBeenCalled();
});

it("takes a small picture as it is", async () => {
  const { asked } = await show(answered, "photo", { sizeBytes: 3_000 });
  expect(asked.mock.calls[0]![0].assets[0]).toMatchObject({ variant: "original" });
});

it.each([
  { host: answered, what: "has no smaller one" },
  { host: older, what: "makes none" },
  { host: offline, what: "does not answer" },
])("asks for the original where the Host $what", async ({ host }) => {
  const { attachmentId, original, source } = await show(host, "unavailable");
  expect(original).toHaveBeenCalledWith(attachmentId, expect.any(AbortSignal));
  expect(source()).toMatch(/^blob:/u);
});

it("asks for a photo while the page still shows saved tasks, and keeps it once the Host is there", async () => {
  const { asked, learn, node, source } = await show(unanswered, "photo");
  const image = node.querySelector("img");
  expect(source()).toBe(smaller);
  await learn(answered);
  expect(node.querySelector("img")).toBe(image);
  expect(asked).toHaveBeenCalledTimes(1);
});

it.each(["no line", "unavailable"] as const)(
  "says nothing is missing before the Host has said who it is, and asks again then (%s)",
  async (early) => {
    const { learn, node, original, source } = await show(unanswered, early);
    expect(node.querySelector(".message-attachment__placeholder")).not.toBeNull();
    expect(original).not.toHaveBeenCalled();
    await learn(answered, "photo");
    expect(source()).toBe(smaller);
    expect(original).not.toHaveBeenCalled();
  },
);

it.each([older, offline])(
  "does not wait for ever for a Host that makes no smaller pictures or does not answer",
  async (host) => {
    const { learn, original, source } = await show(unanswered, "unavailable");
    await learn(host);
    expect(original).toHaveBeenCalledTimes(1);
    expect(source()).toMatch(/^blob:/u);
  },
);

it("tells no path of the person's computer to a Host that has not said who it is", async () => {
  const { asked, learn, source } = await show(unanswered, "photo", { picture: "path" });
  expect(asked).not.toHaveBeenCalled();
  await learn(answered);
  expect(asked).toHaveBeenCalledTimes(1);
  expect(source()).toBe(smaller);
});
