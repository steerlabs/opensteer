import { attachmentMessageMaxCount } from "@opensteer/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as platform from "../../test-support/answer-file-platform.js";

vi.mock(
  "../platform/attachment-draft-files.js",
  () => import("../../test-support/answer-file-platform.js"),
);

const { pasteAttachments, pickAttachments } = await import("./attach.js");
type AttachmentTarget = import("./attach.js").AttachmentTarget;

/*
 * Every way a file is attached goes through here. What can go wrong: one bad photo loses the good
 * ones chosen with it; the order chosen is not the order kept; more is taken than a message holds;
 * a copy nothing holds stays on the phone; a message sent meanwhile gets files it never carried.
 */

const scope = { deploymentId: "dep", kind: "answer", requestId: "req", userId: "usr" } as const;
const { chosenFile } = platform;

function target(sizes: readonly number[] = [], holder: AttachmentTarget["holder"] = "message") {
  const held = sizes.map((sizeBytes) => ({ name: "held", sizeBytes }));
  const open = { current: true };
  const into: AttachmentTarget = {
    held: () => held,
    holder,
    keep: async (picked, refuses) => {
      if (!open.current || refuses(held)) return false;
      held.push(picked);
      return true;
    },
    scope,
  };
  return { into, names: () => held.map(({ name }) => name), open };
}

beforeEach(() => void vi.clearAllMocks());

describe("attaching", () => {
  it("asks Photos for the room that is left, and keeps the order they were chosen in", async () => {
    platform.choosePhotos.mockResolvedValueOnce(
      ["c.jpg", "a.jpg", "b.jpg"].map((n) => chosenFile(n)),
    );
    const message = target([1, 1]);
    expect(await pickAttachments(message.into, "photos")).toBeNull();
    expect(platform.choosePhotos).toHaveBeenCalledWith(attachmentMessageMaxCount - 2);
    expect(message.names()).toEqual(["held", "held", "c.jpg", "a.jpg", "b.jpg"]);
  });

  it("adds the rest when one cannot be read and another would be too much", async () => {
    platform.chooseFiles.mockResolvedValueOnce(
      ["gone.pdf", "huge.zip", "fine.txt"].map((name) => chosenFile(name)),
    );
    platform.importAttachment
      .mockRejectedValueOnce(
        new platform.AttachmentProblem("gone.pdf is no longer there. Choose it again."),
      )
      .mockResolvedValueOnce({
        file: {} as never,
        localUri: "file:///private/huge.draft",
        mediaType: "application/zip",
        name: "huge.zip",
        sizeBytes: 24 * 1_048_576,
      });
    const message = target([30 * 1_048_576]);
    expect(await pickAttachments(message.into, "files")).toBe(
      "2 files were not added. gone.pdf is no longer there. Choose it again. huge.zip would take this message past 50 MB.",
    );
    expect(message.names()).toEqual(["held", "fine.txt"]);
    // Its private copy goes with the refusal.
    expect(platform.removeChatDraftFile).toHaveBeenCalledExactlyOnceWith(
      scope,
      "file:///private/huge.draft",
    );
  });

  it("stops at what a message holds, lets go of the rest, and opens no picker once full", async () => {
    platform.chooseFiles.mockResolvedValueOnce(["a", "b", "c"].map((name) => chosenFile(name)));
    const message = target(Array(attachmentMessageMaxCount - 1).fill(1));
    expect(await pickAttachments(message.into, "files")).toBe(
      "2 files were not added. A message holds at most 10 files.",
    );
    expect(platform.discardAttachmentSource.mock.calls.map(([source]) => source.name)).toEqual([
      "b",
      "c",
    ]);
    platform.chooseFiles.mockClear();
    expect(await pickAttachments(message.into, "files")).toBe("A message holds at most 10 files.");
    expect(platform.chooseFiles).not.toHaveBeenCalled();
    expect(await pickAttachments(target(Array(10).fill(1), "answer").into, "photos")).toBe(
      "An answer holds at most 10 files.",
    );
  });

  it("says each reason once, of the first file it met", async () => {
    const names = ["a.mov", "b.mov", "c.txt", "d.txt", "e.txt"];
    platform.chooseFiles.mockResolvedValueOnce(names.map((name) => chosenFile(name)));
    for (const name of ["a.mov", "b.mov"])
      platform.importAttachment.mockRejectedValueOnce(
        new platform.AttachmentProblem(`${name} is over 25 MB, which is too large to attach.`),
      );
    const message = target(Array(attachmentMessageMaxCount - 1).fill(1));
    expect(await pickAttachments(message.into, "files")).toBe(
      "4 files were not added. a.mov is over 25 MB, which is too large to attach. A message holds at most 10 files.",
    );
    expect(message.names().at(-1)).toBe("c.txt");
  });

  it("says nothing and keeps nothing for a draft that went while the picker was open", async () => {
    platform.choosePhotos.mockResolvedValueOnce([chosenFile("a.jpg"), chosenFile("b.jpg")]);
    const message = target();
    message.open.current = false;
    expect(await pickAttachments(message.into, "photos")).toBeNull();
    expect(platform.removeChatDraftFile).toHaveBeenCalledOnce();
    expect(platform.discardAttachmentSource).toHaveBeenCalledOnce();
  });

  it("keeps no copy of a file the draft could not save", async () => {
    platform.chooseFiles.mockResolvedValueOnce([chosenFile("a.pdf")]);
    const message = target();
    const failing = { ...message.into, keep: () => Promise.reject(new Error("disk full")) };
    expect(await pickAttachments(failing, "files")).toBe(
      "This file could not be saved on this phone.",
    );
    expect(platform.removeChatDraftFile).toHaveBeenCalledExactlyOnceWith(
      scope,
      "file:///chosen/a.pdf.draft",
    );
  });

  it("adds what a paste held and says what it could not read", async () => {
    const answer = target([], "answer");
    const image = { mediaType: "image/png", name: "one.png", uri: "file:///one.png" };
    expect(await pasteAttachments(answer.into, { failed: 1, images: [image], tooLarge: 1 })).toBe(
      "2 files were not added. A pasted image is too large to attach. A pasted image could not be read.",
    );
    expect(answer.names()).toEqual(["one.png"]);
    expect(platform.importAttachment).toHaveBeenCalledWith(scope, { ...image, temporary: true });
  });
});
