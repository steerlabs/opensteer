// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { createId } from "@opensteer/core";
import { MockHostClient } from "@opensteer/client/mock";
import type { OpenTranscriptFile } from "@opensteer/client/host";
import type { FileSource } from "@opensteer/protocol";
import { FileViewer } from "./file-viewer.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
let client: MockHostClient;
afterEach(() => {
  act(() => root.unmount());
  client.dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const path = { kind: "path", path: "/work/story.txt" } as const;
const banner = () => document.querySelector(".file-viewer__banner");

async function mount(source: FileSource = path, initial: DocumentVisibilityState = "visible") {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue(initial);
  const show = (value: DocumentVisibilityState) => {
    visibility.mockReturnValue(value);
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
  };
  client = new MockHostClient({ latencyMs: 0 });
  let text = "BLUE";
  const open = vi
    .spyOn(client.transcriptFiles, "open")
    .mockImplementation(async (): Promise<OpenTranscriptFile> => ({
      status: "ok",
      name: "story.txt",
      resource:
        source.kind === "attachment"
          ? { ...source, revision: text }
          : { kind: "home", key: path.path, revision: text },
      sizeBytes: text.length,
      mediaType: "text/plain",
      preview: { kind: "text", text, truncated: false },
    }));
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root.render(
      <FileViewer
        client={client}
        threadId={createId("thread")}
        input={{ source }}
        onClose={vi.fn()}
      />,
    );
  });
  expect(document.querySelector(".file-line__text")?.textContent).toBe("BLUE");
  expect(banner()).toBeNull();
  return {
    show,
    open,
    rewrite: () => {
      text = "GOLD";
    },
  };
}

it("labels the retained path after return and only reads again on Refresh", async () => {
  const { show, open, rewrite } = await mount();
  const contents = document.querySelector<HTMLElement>('[aria-label="File contents"]')!;
  contents.focus();
  show("visible");
  expect(banner()).toBeNull();
  show("hidden");
  rewrite();
  expect(banner()).toBeNull();
  show("visible");
  expect(open).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(contents);
  expect(contents.textContent).toContain("BLUE");
  expect(banner()?.textContent ?? "").toContain("This file may have changed.");
  const refresh = banner()!.querySelector("button")!;
  expect(refresh.textContent).toContain("Refresh");
  refresh.focus();
  await act(async () => refresh.click());
  expect(open).toHaveBeenCalledTimes(2);
  expect(document.querySelector(".file-line__text")?.textContent).toBe("GOLD");
  expect(banner()).toBeNull();
  expect(document.querySelector(".file-viewer")?.contains(document.activeElement)).toBe(true);
});

it("does not label an initial reveal as a return", async () => {
  const { show, open } = await mount(path, "hidden");
  show("visible");
  expect(banner()).toBeNull();
  expect(open).toHaveBeenCalledTimes(1);
});

it("leaves immutable attachments alone on return", async () => {
  const { show, open } = await mount({ kind: "attachment", attachmentId: createId("attachment") });
  show("hidden");
  show("visible");
  expect(banner()).toBeNull();
  expect(open).toHaveBeenCalledTimes(1);
});
