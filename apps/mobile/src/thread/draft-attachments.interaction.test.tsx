// @vitest-environment happy-dom
import { HostTransportError } from "@opensteer/client/connections";
import { stageAttachment, type HostClient } from "@opensteer/client/host";
import { MemoryPrivateFilesystem } from "@opensteer/client/test-support";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import type { DraftPaste } from "../../modules/composer-editor/paste-events.js";
import { createThreadDraftStore, type DraftAttachment } from "../client/thread-drafts.js";
import type { PickedAttachmentSource } from "../platform/attachment-draft-files.js";
import * as platform from "../../test-support/answer-file-platform.js";
import {
  receiveNativeDraftPastes,
  useDraftAttachments,
  type DraftAttachments,
} from "./draft-attachments.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.mock("../client/mobile-client.js", () => ({
  operationDetail: (error: unknown, fallback: string) =>
    error instanceof Error && error.message ? error.message : fallback,
}));
vi.mock("@opensteer/client/host", async (load) => ({
  ...(await load<typeof import("@opensteer/client/host")>()),
  // Uploads stay in flight: this case is about what reaches the strip.
  stageAttachment: vi.fn(() => new Promise(() => undefined)),
}));
vi.mock(
  "../platform/attachment-draft-files.js",
  () => import("../../test-support/answer-file-platform.js"),
);
beforeEach(() => {
  vi.clearAllMocks();
});

const deploymentId = "dep_0192f4a1-1111-4000-8000-000000000001";
const userId = "usr_0192f4a1-aaaa-4000-8000-00000000000a";
const threadId = "thr_0192f4a1-2222-4000-8000-000000000002";

function fakeConnection() {
  let state = { phase: "ready", readyRevision: 1 };
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    retry: () => undefined,
    set(next: Partial<typeof state>) {
      state = { ...state, ...next };
      listeners.forEach((listener) => listener());
    },
  };
}

async function mountStrip(
  connection: ReturnType<typeof fakeConnection>,
  attached = true,
  saved: readonly DraftAttachment[] = [],
) {
  const drafts = createThreadDraftStore({
    filePath: "/private/drafts.json",
    now: () => new Date("2026-11-14T12:00:00.000Z"),
    privateFiles: new MemoryPrivateFilesystem(),
  });
  await drafts.load();
  if (saved.length > 0) await drafts.writeDraftAttachments(deploymentId, userId, threadId, saved);
  const client = { connection } as unknown as HostClient;
  const strip: { current: DraftAttachments | null } = { current: null };
  function Harness({ connected }: { connected: boolean }) {
    strip.current = useDraftAttachments({
      client: connected ? client : null,
      draftKey: threadId,
      drafts,
      files: { deploymentId, threadId, userId },
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const render = (connected: boolean) =>
    act(async () => root.render(<Harness connected={connected} />));
  await render(attached);
  return { root, strip, render };
}

function controlledUploads() {
  const uploads: { reject(error: unknown): void; resolve(value: unknown): void }[] = [];
  vi.mocked(stageAttachment).mockImplementation(
    () =>
      new Promise((resolve, reject) => {
        uploads.push({ reject, resolve: resolve as (value: unknown) => void });
      }) as ReturnType<typeof stageAttachment>,
  );
  return uploads;
}

const uploaded = {
  id: "att_0192f4a1-3333-4000-8000-000000000003",
  mediaType: "image/png",
  name: "photo.png",
  sizeBytes: 1_024,
};
const copied = (name: string): PickedAttachmentSource => ({
  file: {} as never,
  localUri: `file:///private/${name}`,
  mediaType: "image/jpeg",
  name,
  sizeBytes: 1_024,
});
const photo = {
  images: [
    { uri: "file:///tmp/pasted-images/photo.png", mediaType: "image/png", name: "photo.png" },
  ],
  failed: 0,
  tooLarge: 0,
};

it("keeps a pasted file on the saved draft and starts one upload when the Host attaches", async () => {
  const uploads = controlledUploads();
  const { root, strip, render } = await mountStrip(fakeConnection(), false);
  await act(async () => strip.current!.paste(photo));
  expect(strip.current!.waiting).toBe(true);
  expect(strip.current!.items[0]?.status).toBe("staged");
  expect(uploads).toHaveLength(0);
  await render(true);
  expect(strip.current!.waiting).toBe(false);
  expect(uploads).toHaveLength(1);
  await act(async () => uploads[0]!.resolve(uploaded));
  expect(strip.current!.items[0]?.status).toBe("ready");
  await act(async () => root.unmount());
});

it("an upload the outage interrupted starts again by itself once the connection is back", async () => {
  const uploads = controlledUploads();
  const connection = fakeConnection();
  const { root, strip } = await mountStrip(connection);
  await act(async () => strip.current!.paste(photo));
  expect(uploads).toHaveLength(1);

  await act(async () => {
    connection.set({ phase: "recovering" });
    uploads[0]!.reject(new HostTransportError("unreachable"));
  });
  expect(strip.current!.items[0]).toMatchObject({ error: null, status: "staged" });

  await act(async () => connection.set({ phase: "ready", readyRevision: 2 }));
  expect(uploads).toHaveLength(2);
  await act(async () => uploads[1]!.resolve(uploaded));
  expect(strip.current!.items[0]).toMatchObject({ status: "ready" });
  await act(async () => root.unmount());
});

it("an upload that fails just before the outage is published goes again on recovery", async () => {
  const uploads = controlledUploads();
  const connection = fakeConnection();
  const { root, strip } = await mountStrip(connection);
  await act(async () => strip.current!.paste(photo));

  await act(async () => uploads[0]!.reject(new HostTransportError("unreachable")));
  expect(strip.current!.items[0]).toMatchObject({ status: "error", retryable: true });

  await act(async () => connection.set({ phase: "recovering" }));
  await act(async () => connection.set({ phase: "ready", readyRevision: 2 }));
  expect(uploads).toHaveLength(2);
  await act(async () => uploads[1]!.resolve(uploaded));
  expect(strip.current!.items[0]).toMatchObject({ error: null, status: "ready" });
  await act(async () => root.unmount());
});

it("restarts an upload that fails after its replacement connection is ready", async () => {
  const uploads = controlledUploads();
  const connection = fakeConnection();
  const { root, strip } = await mountStrip(connection);
  try {
    await act(async () => strip.current!.paste(photo));
    await act(async () => connection.set({ phase: "recovering" }));
    await act(async () => connection.set({ phase: "ready", readyRevision: 2 }));
    expect(uploads).toHaveLength(1);
    await act(async () => uploads[0]!.reject(new HostTransportError("unreachable")));
    expect(uploads).toHaveLength(2);
    await act(async () => uploads[1]!.resolve(uploaded));
    expect(strip.current!.items[0]).toMatchObject({ status: "ready" });
  } finally {
    await act(async () => root.unmount());
  }
});

it("saves a native paste after its editor has gone and drops one for a retired draft", async () => {
  const drafts = createThreadDraftStore({
    filePath: "/private/drafts.json",
    now: () => new Date("2026-11-14T12:00:00.000Z"),
    privateFiles: new MemoryPrivateFilesystem(),
  });
  const args = [deploymentId, userId, threadId] as const;
  let receive!: (event: DraftPaste) => void;
  const unsubscribe = receiveNativeDraftPastes(drafts, (listener) => {
    receive = listener;
    return () => {};
  });
  const target = JSON.stringify(drafts.captureEdit(...args));
  try {
    receive({ target, pasted: photo });
    await vi.waitFor(() =>
      expect(drafts.readDraft(...args)?.attachments?.[0]?.name).toBe("photo.png"),
    );

    await drafts.discardDraft(...args);
    await drafts.writeDraft(...args, "A replacement draft");
    const image = { ...photo.images[0]!, uri: "file:///tmp/pasted-images/retired.png" };
    receive({ target, pasted: { images: [image], failed: 0, tooLarge: 0 } });
    await vi.waitFor(() =>
      expect(platform.removeChatDraftFile).toHaveBeenCalledWith(
        { deploymentId, userId, threadId },
        `${image.uri}.draft`,
      ),
    );
    expect(drafts.readDraft(...args)?.text).toBe("A replacement draft");
    expect(drafts.readDraft(...args)?.attachments).toBeUndefined();
  } finally {
    unsubscribe();
  }
});

it("is not settled until the last chosen file is here, so none is sent without the others", async () => {
  const uploads = controlledUploads();
  const { root, strip } = await mountStrip(fakeConnection());
  const slow = Promise.withResolvers<PickedAttachmentSource>();
  platform.choosePhotos.mockResolvedValueOnce(
    ["a.jpg", "b.heic"].map((n) => platform.chosenFile(n)),
  );
  platform.importAttachment
    .mockResolvedValueOnce(copied("a.jpg"))
    .mockReturnValueOnce(slow.promise);
  expect(strip.current!.settled).toBe(true);
  let picked: Promise<void> | undefined;
  await act(async () => {
    picked = strip.current!.pick("photos");
  });
  await act(async () => uploads[0]!.resolve({ ...uploaded, name: "a.jpg" }));
  expect(strip.current!.items).toMatchObject([{ name: "a.jpg", status: "ready" }]);
  expect(strip.current!.settled).toBe(false);

  await act(async () => {
    slow.resolve(copied("b.heic"));
    await picked;
  });
  expect(strip.current!.settled).toBe(false);
  await act(async () => uploads[1]!.resolve({ ...uploaded, name: "b.heic" }));
  expect(strip.current!.items.map(({ name }) => name)).toEqual(["a.jpg", "b.heic"]);
  expect(strip.current!.settled).toBe(true);
  await act(async () => root.unmount());
});

it("renews an expired draft file with a fresh reservation key before sending", async () => {
  const uploads = controlledUploads();
  const { root, strip } = await mountStrip(fakeConnection());
  const now = Date.now;
  let clock = now();
  const spy = vi.spyOn(Date, "now").mockImplementation(() => clock);
  try {
    await act(async () => strip.current!.paste(photo));
    expect(uploads).toHaveLength(1);
    const firstKey = vi.mocked(stageAttachment).mock.calls[0]![1].reservationKey;
    const firstExpiry = new Date(clock + 24 * 60 * 60_000).toISOString();
    await act(async () =>
      uploads[0]!.resolve({ ...uploaded, messageId: null, expiresAt: firstExpiry }),
    );
    expect(strip.current!.items[0]).toMatchObject({ attachmentId: uploaded.id, status: "ready" });
    expect(strip.current!.renew()).toBe(false);

    // Past the 24-hour reservation window, renew re-uploads from the local copy under a new key.
    clock += 24 * 60 * 60_000 + 1_000;
    let renewing = false;
    await act(async () => {
      renewing = strip.current!.renew();
    });
    expect(renewing).toBe(true);
    await vi.waitFor(() => expect(uploads).toHaveLength(2));
    const secondCall = vi.mocked(stageAttachment).mock.calls[1]![1];
    expect(secondCall.attachmentId).toBeNull();
    expect(secondCall.reservationKey).not.toBe(firstKey);

    const replacementId = "att_0192f4a1-4444-4000-8000-000000000004";
    await act(async () =>
      uploads[1]!.resolve({
        ...uploaded,
        id: replacementId,
        messageId: null,
        expiresAt: new Date(clock + 24 * 60 * 60_000).toISOString(),
      }),
    );
    expect(strip.current!.items[0]).toMatchObject({ attachmentId: replacementId, status: "ready" });
    expect(strip.current!.renew()).toBe(false);
  } finally {
    spy.mockRestore();
    await act(async () => root.unmount());
  }
});

it("asks the Host about a finished file saved without its expiry, once it can be reached", async () => {
  const uploads = controlledUploads();
  const connection = fakeConnection();
  connection.set({ phase: "recovering" });
  // As a phone saved it before it kept the expiry; the other is known never to expire.
  const old: DraftAttachment = {
    attachmentId: uploaded.id,
    localUri: "file:///private/old.draft",
    mediaType: "image/png",
    name: "photo.png",
    sizeBytes: 1_024,
    status: "ready",
  };
  const kept: DraftAttachment = {
    ...old,
    attachmentId: "att_0192f4a1-8888-4000-8000-000000000008",
    expiresAt: null,
    localUri: "file:///private/kept.draft",
  };
  const { root, strip } = await mountStrip(connection, true, [old, kept]);
  try {
    // Out of reach nobody can tell, so the message can still go to wait here.
    expect(strip.current!.renew()).toBe(false);
    expect(strip.current!.settled).toBe(true);
    expect(uploads).toHaveLength(0);

    await act(async () => connection.set({ phase: "ready", readyRevision: 2 }));
    await vi.waitFor(() => expect(uploads).toHaveLength(1));
    expect(vi.mocked(stageAttachment).mock.calls[0]![1].attachmentId).toBe(old.attachmentId);
    expect(strip.current!.settled).toBe(false);

    const expiresAt = Date.now() + 24 * 60 * 60_000;
    await act(async () =>
      uploads[0]!.resolve({
        ...uploaded,
        messageId: null,
        expiresAt: new Date(expiresAt).toISOString(),
      }),
    );
    expect(strip.current!.items).toMatchObject([
      { attachmentId: old.attachmentId, expiresAt, status: "ready" },
      { attachmentId: kept.attachmentId, expiresAt: null, status: "ready" },
    ]);
    // Known now, so nothing is asked again.
    let renewing = true;
    await act(async () => {
      renewing = strip.current!.renew();
    });
    expect(renewing).toBe(false);
    expect(uploads).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
  }
});

it("marks an expired Host-only draft file unavailable with a clear message and keeps bound files reusable", async () => {
  const connection = fakeConnection();
  const drafts = createThreadDraftStore({
    filePath: "/private/drafts.json",
    now: () => new Date("2026-11-14T12:00:00.000Z"),
    privateFiles: new MemoryPrivateFilesystem(),
  });
  await drafts.load();
  const now = Date.now;
  let clock = now();
  const spy = vi.spyOn(Date, "now").mockImplementation(() => clock);
  const boundId = "att_0192f4a1-5555-4000-8000-000000000005";
  const unboundId = "att_0192f4a1-6666-4000-8000-000000000006";
  const getAttachment = vi.fn(async (id: string) => ({
    ...uploaded,
    id,
    state: "ready",
    messageId: id === boundId ? "msg_0192f4a1-7777-4000-8000-000000000007" : null,
    expiresAt: new Date(clock + 24 * 60 * 60_000).toISOString(),
  }));
  const client = { connection, getAttachment } as unknown as HostClient;
  const strip: { current: DraftAttachments | null } = { current: null };
  function Harness() {
    strip.current = useDraftAttachments({
      client,
      draftKey: threadId,
      drafts,
      files: { deploymentId, threadId, userId },
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<Harness />));
    await act(async () =>
      strip.current!.restore([
        {
          localUri: null,
          part: {
            artifactId: boundId,
            mediaType: "image/png",
            name: "bound.png",
            sizeBytes: 1_024,
            type: "artifact",
          },
        },
        {
          localUri: null,
          part: {
            artifactId: unboundId,
            mediaType: "image/png",
            name: "expired.png",
            sizeBytes: 1_024,
            type: "artifact",
          },
        },
      ]),
    );
    await vi.waitFor(() =>
      expect(strip.current!.items).toMatchObject([
        { attachmentId: boundId, status: "ready" },
        { attachmentId: unboundId, status: "ready" },
      ]),
    );

    clock += 24 * 60 * 60_000 + 1_000;
    let renewing = false;
    await act(async () => {
      renewing = strip.current!.renew();
    });
    expect(renewing).toBe(true);
    expect(strip.current!.items).toMatchObject([
      { attachmentId: boundId, status: "ready" },
      {
        attachmentId: unboundId,
        error: "This file is no longer available. Remove it and attach it again.",
        retryable: false,
        status: "error",
      },
    ]);
  } finally {
    spy.mockRestore();
    await act(async () => root.unmount());
  }
});

it("uploads an expired file again after a restart while the Home still clears the old upload away", async () => {
  const { stageAttachment: staging } =
    await vi.importActual<typeof import("@opensteer/client/host")>("@opensteer/client/host");
  vi.mocked(stageAttachment).mockImplementation(staging);
  platform.openChatDraftFile.mockReturnValue(new Blob([new Uint8Array(1_024)]));
  const day = 24 * 60 * 60_000;
  let clock = Date.now();
  const spy = vi.spyOn(Date, "now").mockImplementation(() => clock);
  // A Home answers a key it knows with the upload it made for it.
  const uploads = new Map<string, { id: string; state: string; expiresAt: string }>();
  const view = (upload: { id: string; state: string; expiresAt: string }) => ({
    ...uploaded,
    ...upload,
    messageId: null,
  });
  const byId = (id: string) => [...uploads.values()].find((upload) => upload.id === id)!;
  const connection = fakeConnection();
  const client = {
    connection,
    createAttachment: async ({ idempotencyKey }: { idempotencyKey: string }) => {
      const upload = uploads.get(idempotencyKey) ?? {
        id: `att_${uploads.size + 1}`,
        state: "uploading",
        expiresAt: new Date(clock + day).toISOString(),
      };
      uploads.set(idempotencyKey, upload);
      return view(upload);
    },
    getAttachment: async (id: string) => view(byId(id)),
    uploadAttachment: async ({ attachmentId }: { attachmentId: string }) => {
      byId(attachmentId).state = "ready";
      return view(byId(attachmentId));
    },
  } as unknown as HostClient;
  const privateFiles = new MemoryPrivateFilesystem();
  const strip: { current: DraftAttachments | null } = { current: null };
  /** Starts the app: only what the phone saved is there. */
  const start = async () => {
    const drafts = createThreadDraftStore({
      filePath: "/private/drafts.json",
      now: () => new Date("2026-11-14T12:00:00.000Z"),
      privateFiles,
    });
    await drafts.load();
    function Harness() {
      strip.current = useDraftAttachments({
        client,
        draftKey: threadId,
        drafts,
        files: { deploymentId, threadId, userId },
      });
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(<Harness />));
    return async () => {
      await act(async () => drafts.flush());
      await act(async () => root.unmount());
    };
  };
  try {
    const quit = await start();
    await act(async () => strip.current!.paste(photo));
    await vi.waitFor(() =>
      expect(strip.current!.items).toMatchObject([{ attachmentId: "att_1", status: "ready" }]),
    );

    // A day later the phone is out of reach, so the renewed file only waits.
    await act(async () => connection.set({ phase: "recovering" }));
    clock += day + 1_000;
    await act(async () => {
      strip.current!.renew();
    });
    expect(strip.current!.items).toMatchObject([{ attachmentId: null, status: "staged" }]);
    await quit();

    byId("att_1").state = "deleting";
    connection.set({ phase: "ready", readyRevision: 2 });
    const quitAgain = await start();
    try {
      await vi.waitFor(() =>
        expect(strip.current!.items).toMatchObject([
          { attachmentId: "att_2", error: null, status: "ready" },
        ]),
      );
    } finally {
      await quitAgain();
    }
  } finally {
    spy.mockRestore();
  }
});
