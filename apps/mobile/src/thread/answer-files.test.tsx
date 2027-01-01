// @vitest-environment happy-dom
import { HostClientRequestError, stageAttachment, type HostClient } from "@opensteer/client/host";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as platform from "../../test-support/answer-file-platform.js";

const staged = vi.hoisted(() => ({
  calls: [] as { reservationKey: string; attachmentId: string | null }[],
  expiresAt: "2099-01-01T00:00:00.000Z",
}));

vi.mock(
  "../platform/attachment-draft-files.js",
  () => import("../../test-support/answer-file-platform.js"),
);
vi.mock("@opensteer/client/host", async (load) => ({
  ...(await load<typeof import("@opensteer/client/host")>()),
  stageAttachment: vi.fn(
    async (
      _client: unknown,
      input: { reservationKey: string; attachmentId: string | null; name: string },
    ) => {
      staged.calls.push({ attachmentId: input.attachmentId, reservationKey: input.reservationKey });
      return {
        expiresAt: staged.expiresAt,
        id: `att_${staged.calls.length}`,
        mediaType: "image/jpeg",
        name: input.name,
        sizeBytes: 5,
        state: "ready",
      };
    },
  ),
}));

const { resetAnswerFilesForTests, useAnswerFiles, useEditFiles } =
  await import("./answer-files.js");
type Files = ReturnType<typeof useAnswerFiles>;

const discardAttachment = vi.fn(async () => undefined);
const client = {
  discardAttachment,
  getSnapshot: () => ({ deploymentId: "dep_1", user: { id: "usr_1" } }),
} as unknown as HostClient;
const requestId = "req_00000000-0000-4000-8000-000000000001";

let root: Root | null = null;
let current: Files | null = null;

function Probe({ open }: { readonly open: boolean }) {
  current = useAnswerFiles({ hostClient: client, open, requestId });
  return null;
}

async function render(open: boolean) {
  if (!root) root = createRoot(document.createElement("div"));
  await act(async () => root!.render(<Probe open={open} />));
}

async function pickPassport() {
  platform.choosePhotos.mockResolvedValueOnce([platform.chosenFile("passport.jpg")]);
  await act(async () => current!.pick("passport", "photos"));
  await act(async () => undefined);
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  current = null;
  staged.calls.length = 0;
  staged.expiresAt = "2099-01-01T00:00:00.000Z";
  resetAnswerFilesForTests();
  vi.clearAllMocks();
});

describe("answer files", () => {
  it("keeps its copies apart from the task's message draft, and clears copies no answer holds", async () => {
    await render(true);
    expect(platform.removeHeldDraftFiles).toHaveBeenCalledOnce();
    await pickPassport();
    expect(platform.importAttachment).toHaveBeenCalledWith(
      { deploymentId: "dep_1", kind: "answer", requestId, userId: "usr_1" },
      expect.objectContaining({ name: "passport.jpg" }),
    );
    expect(current!.settled).toBe(true);
    expect(current!.parts.get("passport")).toEqual([
      expect.objectContaining({ artifactId: "att_1", name: "passport.jpg" }),
    ]);
  });

  it("can retry an answer after freeing space on the Home", async () => {
    vi.mocked(stageAttachment).mockRejectedValueOnce(
      new HostClientRequestError({
        code: "conflict",
        reason: "disk-full",
        message: "Storage full",
        status: 409,
      }),
    );
    await render(true);
    await pickPassport();
    expect(current!.items[0]).toMatchObject({
      error: expect.stringContaining("space"),
      retryable: true,
      status: "failed",
    });
    await act(async () => current!.retry(current!.items[0]!.key));
    expect(current!.settled).toBe(true);
  });

  it("uploads a file again under a new reservation once the Host would no longer take it", async () => {
    staged.expiresAt = new Date(Date.now() + 60_000).toISOString();
    await render(true);
    await pickPassport();
    expect(staged.calls).toHaveLength(1);
    let waiting = false;
    await act(async () => {
      waiting = current!.refresh();
    });
    await act(async () => undefined);
    expect(waiting).toBe(true);
    expect(staged.calls).toHaveLength(2);
    expect(staged.calls[1]).toMatchObject({ attachmentId: null });
    expect(staged.calls[1]!.reservationKey).not.toBe(staged.calls[0]!.reservationKey);
    expect(current!.parts.get("passport")).toEqual([
      expect.objectContaining({ artifactId: "att_2" }),
    ]);
  });

  it("takes a photo from the camera and a paste by the way it takes a pick", async () => {
    await render(true);
    await act(async () => current!.take("passport", platform.chosenFile("Photo 14.32.05.jpg")));
    await act(async () =>
      current!.paste("visa", {
        failed: 1,
        images: [{ mediaType: "image/png", name: "Pasted.png", uri: "file:///pasted.png" }],
        tooLarge: 0,
      }),
    );
    await act(async () => undefined);
    expect(current!.items.map(({ fieldId, name }) => [fieldId, name])).toEqual([
      ["passport", "Photo 14.32.05.jpg"],
      ["visa", "Pasted.png"],
    ]);
    expect(current!.notice).toBe("A pasted image could not be read.");
  });

  it("adds to a waiting message being edited the same way, and calls it a message", async () => {
    const messageId = "msg_00000000-0000-4000-8000-000000000001";
    // Two the message was sent with, which the Home counts with whatever is added.
    const has = [{ sizeBytes: 1_024 }, { sizeBytes: 1_024 }];
    function Edit() {
      current = useEditFiles(client, messageId, has);
      return null;
    }
    root = createRoot(document.createElement("div"));
    await act(async () => root!.render(<Edit />));
    platform.chooseFiles.mockResolvedValueOnce(
      Array.from({ length: 11 }, (_, index) => platform.chosenFile(`page-${index}.jpg`)),
    );
    await act(async () => current!.pick("message", "files"));
    expect(platform.importAttachment).toHaveBeenCalledWith(
      { deploymentId: "dep_1", kind: "edit", messageId, userId: "usr_1" },
      expect.objectContaining({ name: "page-0.jpg" }),
    );
    expect(current!.items).toHaveLength(8);
    expect(current!.held).toBe(10);
    expect(current!.notice).toBe("3 files were not added. A message holds at most 10 files.");
  });

  it("sets the files aside once the question closes, wherever it was closed", async () => {
    await render(true);
    await pickPassport();
    await render(false);
    expect(current!.items).toEqual([]);
    expect(discardAttachment).toHaveBeenCalledWith("att_1");
    expect(platform.removeChatDraftFile).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "answer", requestId }),
      "file:///chosen/passport.jpg.draft",
    );
  });
});
