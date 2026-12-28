// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { attachmentUploadLifetimeMs, createId } from "@opensteer/core";
import type { HostClient } from "@opensteer/client/host";
import { controlledClientSession } from "@opensteer/client/test-support";
import { Composer, type ComposerSubmission } from "./composer.js";
import { discardAllStagedFiles } from "./attachments/use-staged-attachments.js";
import { composerDrafts } from "./composer-drafts.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
afterEach(() => {
  act(() => root.unmount());
  discardAllStagedFiles();
  localStorage.clear();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

it("renews a draft file before sending after its reservation expires", async () => {
  const node = document.body.appendChild(document.createElement("div"));
  root = createRoot(node);
  const { connection } = controlledClientSession();
  const scope = "reply-with-file";
  const first = createId("attachment");
  const second = createId("attachment");
  const file = new File(["abc"], "notes.txt", { type: "text/plain" });
  const details = {
    mediaType: file.type,
    messageId: null,
    name: file.name,
    sizeBytes: file.size,
  };
  const createAttachment = vi
    .fn()
    .mockResolvedValueOnce({ ...details, id: first, state: "uploading" })
    .mockResolvedValueOnce({ ...details, id: second, state: "uploading" });
  const uploadAttachment = vi.fn(async ({ attachmentId }: { attachmentId: string }) => ({
    ...details,
    id: attachmentId,
    state: "ready",
    expiresAt: new Date(Date.now() + attachmentUploadLifetimeMs).toISOString(),
  }));
  const client = { connection, createAttachment, uploadAttachment } as unknown as HostClient;
  const send = vi.fn(async (_body: string, _submission: ComposerSubmission) => undefined);
  await act(async () => {
    root.render(
      <Composer
        attachments={{ client, deploymentId: "deployment", scope }}
        connection={connection}
        draftKey={scope}
        onSend={send}
        placeholder="Reply…"
      />,
    );
  });
  const input = node.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const button = () => node.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!;
  const savedId = () => composerDrafts.read(scope)?.files[0]?.part?.artifactId;
  await vi.waitFor(() => expect(savedId()).toBe(first));
  expect(button().disabled).toBe(false);

  const now = Date.now;
  vi.spyOn(Date, "now").mockImplementation(() => now() + attachmentUploadLifetimeMs + 1000);
  await act(async () => button().click());
  await vi.waitFor(() =>
    expect(send.mock.calls.length + uploadAttachment.mock.calls.length).toBe(2),
  );
  expect(send).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(savedId()).toBe(second));
  await act(async () => button().click());
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(send.mock.calls[0]![1].attachments).toMatchObject([{ artifactId: second }]);
});
