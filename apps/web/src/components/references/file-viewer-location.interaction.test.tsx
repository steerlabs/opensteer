// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import { createId } from "@opensteer/core";
import type { FileResource, FileSource } from "@opensteer/protocol";
import { FileViewer } from "./file-viewer.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const runId = createId("run");
const attachmentId = createId("attachment");
const home = { kind: "home", key: "internal-key", revision: "r1" } as const;
const fromRun = (path: string) => ({ kind: "path", path, runId }) as const;

async function locationOf(source: FileSource, resource: FileResource) {
  const client = new MockHostClient({ latencyMs: 0 });
  const open = vi.spyOn(client.transcriptFiles, "open").mockResolvedValue({
    status: "ok",
    name: "report.md",
    resource,
    sizeBytes: 6,
    mediaType: "text/markdown",
    preview: { kind: "text", text: "Report", truncated: false },
  });
  const root = createRoot(document.createElement("div"));
  onTestFinished(() => {
    act(() => root.unmount());
    client.dispose();
  });
  const threadId = createId("thread");
  await act(async () =>
    root.render(
      <FileViewer client={client} input={{ source }} threadId={threadId} onClose={vi.fn()} />,
    ),
  );
  expect(open).toHaveBeenCalledExactlyOnceWith(threadId, source, expect.any(AbortSignal));
  const header = document.querySelector(".file-viewer__header")!;
  expect(header.querySelector(".file-viewer__title")?.textContent).toBe("report.md");
  expect(header.innerHTML).not.toContain(home.key);
  const folder = header.querySelector<HTMLElement>(".file-viewer__dir");
  return [folder?.textContent, folder?.title];
}

it.each([
  ["out/report.md", "Agent home · out"],
  ["out/January/report.md", "Agent home · out/January"],
  ["report.md", "Agent home"],
])("identifies the Agent home copy of a run's relative link %s", async (path, label) => {
  expect(await locationOf(fromRun(path), home)).toEqual([label, label]);
});

it("keeps the original folder for the same link resolved in the task", async () => {
  const task = { ...home, kind: "task", runId } as const;
  expect(await locationOf(fromRun("out/report.md"), task)).toEqual(["out", "out"]);
});

it("does not infer a root for a path without a run", async () => {
  expect(await locationOf({ kind: "path", path: "out/report.md" }, home)).toEqual(["out", "out"]);
});

it.each(["/work/out", "C:\\work\\out", "~/out"])(
  "leaves explicit paths under %s alone",
  async (dir) => {
    expect(await locationOf(fromRun(dir + "/report.md"), home)).toEqual([dir, dir]);
  },
);

it("leaves attachments without a folder label", async () => {
  const attachment = { kind: "attachment", attachmentId } as const;
  expect(await locationOf(attachment, { ...attachment, revision: "r1" })).toEqual([
    undefined,
    undefined,
  ]);
});
