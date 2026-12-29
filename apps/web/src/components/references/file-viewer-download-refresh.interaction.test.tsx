// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createId } from "@opensteer/core";
import type { TranscriptFileContent, TranscriptFileOpen } from "@opensteer/protocol";
import {
  HostClientRequestError,
  TranscriptFileController,
  type HostClient,
} from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";

import * as fileActions from "../file-actions.js";
import { Markdown } from "../markdown.js";
import { PopUpProvider } from "../pop-up.js";
import type { WorkspaceNavigation } from "../workspace/navigation.js";
import { WorkspaceProvider } from "../workspace/workspace-context.js";
import { PersonalReferences } from "./reference-scope.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const roots: Root[] = [];
const disposables: { dispose(): void }[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const item of disposables.splice(0)) item.dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function mountPersonal(client: HostClient, threadId: string, words: ReactNode) {
  let router: ReturnType<typeof createMemoryRouter> | null = null;
  const nav = {
    showLauncher: vi.fn(),
    conversationHref: (to: string) => to,
    openPage: (to: string) => void router!.navigate(to),
    openConversation: (path: string) => void router!.navigate(path),
  } as unknown as WorkspaceNavigation;
  router = createMemoryRouter(
    [
      {
        path: "*",
        element: (
          <WorkspaceProvider nav={nav} openDrawer={() => undefined}>
            <PopUpProvider>
              <PersonalReferences client={client} threadId={threadId}>
                {words}
              </PersonalReferences>
            </PopUpProvider>
          </WorkspaceProvider>
        ),
      },
    ],
    { initialEntries: [`/tasks/${threadId}`] },
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(<RouterProvider router={router} />));
  return container;
}

function createChangingFileHost(initial: { revision: string; text: string }) {
  let current: { revision: string; text: string } | null = initial;
  const encoder = new TextEncoder();
  const openFile = vi.fn(async (): Promise<TranscriptFileOpen> => {
    if (!current) return { status: "unavailable" };
    const bytes = encoder.encode(current.text);
    return {
      status: "ok",
      resource: { kind: "home", key: "notes.txt", revision: current.revision },
      name: "notes.txt",
      sizeBytes: bytes.byteLength,
      mediaType: "text/plain",
      preview: { kind: "text", text: current.text, truncated: false },
    };
  });
  const readFile = vi.fn(
    async (input: { resource: { revision: string } }): Promise<TranscriptFileContent> => {
      if (!current || input.resource.revision !== current.revision) {
        throw new HostClientRequestError({
          code: "not_found",
          message: "Not found",
          status: 404,
          retryable: false,
        });
      }
      const bytes = encoder.encode(current.text);
      return {
        bytes,
        metadata: {
          contentType: "text/plain",
          etag: current.revision,
          modifiedAt: null,
          sizeBytes: bytes.byteLength,
          truncated: false,
        },
      };
    },
  );
  return {
    openFile,
    readFile,
    setCurrent(next: { revision: string; text: string } | null) {
      current = next;
    },
  };
}

function attachFileHost(host: ReturnType<typeof createChangingFileHost>) {
  const threadId = createId("thread");
  const client = new MockHostClient({ latencyMs: 0 });
  disposables.push(client);
  const files = new TranscriptFileController({
    rpc: { openFile: host.openFile, readFile: host.readFile },
  });
  disposables.push(files);
  Object.defineProperty(client, "transcriptFiles", { value: files });
  const container = mountPersonal(
    client,
    threadId,
    <Markdown text="See [notes.txt](/home/person/Opensteer/notes.txt)." />,
  );
  return { container };
}

async function openNotes(container: HTMLElement) {
  const chip = [...container.querySelectorAll<HTMLElement>(".ref-chip")].find((node) =>
    node.textContent?.startsWith("notes.txt"),
  );
  if (!chip) throw new Error("No notes.txt chip");
  await act(async () => chip.click());
  await vi.waitFor(() => {
    expect(document.querySelector(".file-viewer")).not.toBeNull();
    expect(document.querySelector('button[aria-label="Download"]')).not.toBeNull();
  });
}

describe("downloading an open file after it changes on disk", () => {
  it("reopens once, updates the viewer, and downloads the newer file", async () => {
    const save = vi.spyOn(fileActions, "saveFile").mockImplementation(() => undefined);

    const host = createChangingFileHost({ revision: "r1", text: "First draft" });
    const { container } = attachFileHost(host);
    await openNotes(container);
    expect(document.querySelector(".file-viewer")!.textContent).toContain("First draft");

    host.setCurrent({ revision: "r2", text: "Updated draft" });
    const download = document.querySelector<HTMLButtonElement>('button[aria-label="Download"]')!;
    await act(async () => download.click());

    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save).toHaveBeenCalledWith(expect.any(Blob), "notes.txt");
    expect(await (save.mock.calls[0]![0] as Blob).text()).toBe("Updated draft");
    expect(document.querySelector(".file-viewer")!.textContent).toContain("Updated draft");
    expect(document.querySelector(".file-viewer")!.textContent).not.toContain("isn't available");
    expect(host.openFile).toHaveBeenCalledTimes(2);
    expect(host.readFile).toHaveBeenCalledTimes(2);
  });

  it("says the file isn't available when it is truly gone", async () => {
    const save = vi.spyOn(fileActions, "saveFile").mockImplementation(() => undefined);
    const host = createChangingFileHost({ revision: "r1", text: "First draft" });
    const { container } = attachFileHost(host);
    await openNotes(container);

    host.setCurrent(null);
    const download = document.querySelector<HTMLButtonElement>('button[aria-label="Download"]')!;
    await act(async () => download.click());

    await vi.waitFor(() =>
      expect(document.querySelector(".file-viewer")!.textContent).toContain("This isn't available"),
    );
    expect(save).not.toHaveBeenCalled();
    expect(host.openFile).toHaveBeenCalledTimes(2);
    expect(host.readFile).toHaveBeenCalledTimes(1);
  });

  it("retries at most once when a file keeps changing during download", async () => {
    const save = vi.spyOn(fileActions, "saveFile").mockImplementation(() => undefined);
    let rev = 1;
    const encoder = new TextEncoder();
    const openFile = vi.fn(async (): Promise<TranscriptFileOpen> => {
      const text = `Revision ${rev}`;
      const bytes = encoder.encode(text);
      return {
        status: "ok",
        resource: { kind: "home", key: "notes.txt", revision: `r${rev++}` },
        name: "notes.txt",
        sizeBytes: bytes.byteLength,
        mediaType: "text/plain",
        preview: { kind: "text", text, truncated: false },
      };
    });
    const readFile = vi.fn(async (): Promise<TranscriptFileContent> => {
      throw new HostClientRequestError({
        code: "not_found",
        message: "Not found",
        status: 404,
        retryable: false,
      });
    });

    const threadId = createId("thread");
    const client = new MockHostClient({ latencyMs: 0 });
    disposables.push(client);
    const files = new TranscriptFileController({ rpc: { openFile, readFile } });
    disposables.push(files);
    Object.defineProperty(client, "transcriptFiles", { value: files });
    const container = mountPersonal(
      client,
      threadId,
      <Markdown text="See [notes.txt](/home/person/Opensteer/notes.txt)." />,
    );
    await openNotes(container);

    const download = document.querySelector<HTMLButtonElement>('button[aria-label="Download"]')!;
    await act(async () => download.click());

    await vi.waitFor(() =>
      expect(document.querySelector(".file-viewer")!.textContent).toContain("This isn't available"),
    );
    expect(save).not.toHaveBeenCalled();
    expect(openFile).toHaveBeenCalledTimes(2);
    expect(readFile).toHaveBeenCalledTimes(2);
  });
});
