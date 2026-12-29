// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createId } from "@opensteer/core";
import { MockHostClient } from "@opensteer/client/mock";
import * as fileActions from "../file-actions.js";
import { FileViewer } from "./file-viewer.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let client: MockHostClient;
let root: Root;
const bytes = new Blob(["ZIP"]);
const buttons = () => [
  ...document.querySelectorAll<HTMLButtonElement>('.file-viewer button[title="Download"]'),
];
const click = (button: HTMLButtonElement) => act(async () => button.click());
const alerts = () => document.querySelectorAll('.file-viewer [role="alert"]');

beforeEach(async () => {
  client = new MockHostClient({ latencyMs: 0 });
  vi.spyOn(fileActions, "saveFile").mockImplementation(() => undefined);
  const source = { kind: "path", path: "report.zip" } as const;
  vi.spyOn(client.transcriptFiles, "open").mockResolvedValue({
    status: "ok",
    name: source.path,
    resource: { kind: "home", key: source.path, revision: "r1" },
    sizeBytes: bytes.size,
    mediaType: "application/zip",
    preview: { kind: "download" },
  });
  root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      <FileViewer
        client={client}
        threadId={createId("thread")}
        input={{ source }}
        onClose={vi.fn()}
      />,
    ),
  );
  expect(buttons()).toHaveLength(2);
});

afterEach(() => {
  act(() => root.unmount());
  client.dispose();
  vi.restoreAllMocks();
});

it("clears the binary download failure when retrying from the header", async () => {
  vi.spyOn(client.transcriptFiles, "whole")
    .mockResolvedValueOnce({ status: "unreachable" })
    .mockResolvedValueOnce({ status: "ok", bytes });
  await click(buttons()[1]!);
  expect(alerts()).toHaveLength(1);
  expect(alerts()[0]?.textContent).toContain("Couldn't download this file.");
  await click(buttons()[0]!);
  expect(fileActions.saveFile).toHaveBeenCalledExactlyOnceWith(bytes, "report.zip");
  expect(alerts()).toHaveLength(0);
});

it("shares one pending download and one save across the header and body", async () => {
  const pending = Promise.withResolvers<{ status: "ok"; bytes: Blob }>();
  const whole = vi.spyOn(client.transcriptFiles, "whole").mockReturnValue(pending.promise);
  await click(buttons()[0]!);
  const disabled = buttons().map((button) => button.disabled);
  await click(buttons()[1]!);
  await act(async () => pending.resolve({ status: "ok", bytes }));
  expect(fileActions.saveFile).toHaveBeenCalledExactlyOnceWith(bytes, "report.zip");
  expect(whole).toHaveBeenCalledOnce();
  expect(disabled).toEqual([true, true]);
  expect(buttons().every((button) => !button.disabled)).toBe(true);
});
