import { createId } from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import {
  composerDraftKey,
  createComposerDraftStore,
  transactionalComposerDrafts,
  type DraftStorage,
} from "./composer-drafts.js";

function memoryStorage(): DraftStorage {
  const entries = new Map<string, string>();
  return {
    getItem: (key) => entries.get(key) ?? null,
    key: (index) => [...entries.keys()][index] ?? null,
    get length() {
      return entries.size;
    },
    removeItem: (key) => void entries.delete(key),
    setItem: (key, value) => void entries.set(key, value),
  };
}

const scope = { deploymentId: "deployment", userId: "user" };
const task = (draftId: string) => composerDraftKey(scope, { kind: "task", draftId });
const reply = (threadId: string) => composerDraftKey(scope, { kind: "thread", threadId });

describe("composer drafts", () => {
  it("keeps nothing for a draft with nothing in it, and forgets one emptied", () => {
    const storage = memoryStorage();
    const drafts = createComposerDraftStore(() => storage);

    drafts.update(task("a"), { text: "   " });
    expect(storage.length).toBe(0);

    drafts.update(task("a"), { text: "words" });
    expect(drafts.read(task("a"))?.text).toBe("words");
    drafts.update(task("a"), { text: "" });
    expect(drafts.read(task("a"))).toBeNull();
    expect(storage.length).toBe(0);
  });

  it.each(["", "Notes"])(
    "serializes only the saved draft on each text edit starting from %j",
    async (initial) => {
      const storage = memoryStorage();
      const key = reply("card");
      const store = createComposerDraftStore(
        () => storage,
        () => 1,
      );
      const named = { mediaType: "text/plain", name: "notes.txt", sizeBytes: 3 };
      const part = { ...named, artifactId: "notes", type: "artifact" } as const;
      const files = initial ? [{ ...named, part }] : [];
      if (initial) store.update(key, { text: initial, files });
      store.open(key);
      const seed = store.read(key);
      let editId = seed?.editId;
      const revisions = new Set<string>();
      const writes = vi.spyOn(storage, "setItem");
      let completed = 0;
      let comparisons = 0;
      let saves = 0;
      const drafts = transactionalComposerDrafts(store, async (_, edit) => {
        // Both comparison helpers serialize arrays. The stored draft is an object.
        const stringify = vi.spyOn(JSON, "stringify");
        try {
          if (edit("unchanged") === "unchanged") completed++;
          for (const [value] of stringify.mock.calls) {
            if (Array.isArray(value)) comparisons++;
            else if (value && typeof value === "object" && "text" in value) saves++;
          }
        } finally {
          stringify.mockRestore();
        }
      });

      for (let i = 1; i <= 120; i++) {
        const text = initial + "x".repeat(i);
        expect(await drafts.update(key, { text }, editId)).toBe(true);
        const reopened = createComposerDraftStore(() => storage).read(key)!;
        editId ??= reopened.editId;
        expect(reopened).toEqual({
          editId: expect.any(String),
          files,
          quote: null,
          revision: expect.any(String),
          text,
          updatedAt: 1,
        });
        expect(reopened.editId).toBe(editId);
        expect(reopened.revision).not.toBe(seed?.revision);
        revisions.add(reopened.revision!);
      }
      expect(revisions.size).toBe(120);
      expect(writes).toHaveBeenCalledTimes(120);
      expect({ completed, saves, comparisons }).toEqual({
        completed: 120,
        saves: 120,
        comparisons: 0,
      });
    },
  );

  it("still compares files, quotes, places, targets and picks when the words match", () => {
    const storage = memoryStorage();
    const drafts = createComposerDraftStore(() => storage);
    const key = task("a");
    const text = "Keep these words";
    const phone = {
      type: "phone",
      display: "main",
      machineId: createId("device"),
      name: "Phone",
    } as const;
    drafts.update(key, { text });
    for (const change of [
      { files: [{ mediaType: "text/plain", name: "notes.txt", part: null, sizeBytes: 3 }] },
      { quote: { attribution: "Author", excerpt: "Notes", messageId: "message" } },
      { places: [phone] },
      { workspaceTarget: { environmentId: "computer", scope: "workspace" } },
    ]) {
      const before = drafts.read(key)!;
      expect(drafts.update(key, { text, ...change })).toBe(true);
      const saved = drafts.read(key)!;
      expect(saved).toMatchObject({
        ...before,
        ...change,
        revision: expect.any(String),
        updatedAt: expect.any(Number),
      });
      expect(saved.revision).not.toBe(before.revision);
    }
    const revision = drafts.read(key)!.revision;
    const pick = { freshContext: true } as const;
    expect(drafts.update(key, { text, pick })).toBe(true);
    expect(drafts.read(key)).toMatchObject({ text, pick, revision });
    const writes = vi.spyOn(storage, "setItem");
    expect(drafts.update(key, { text })).toBe(true);
    expect(writes).not.toHaveBeenCalled();
  });

  it("never lets one window's write disturb another window's draft", () => {
    const storage = memoryStorage();
    const first = createComposerDraftStore(() => storage);
    const second = createComposerDraftStore(() => storage);

    first.update(task("a"), { text: "from the first window" });
    second.update(task("b"), { text: "from the second window" });
    first.update(task("a"), { text: "still the first window" });

    expect(second.read(task("a"))?.text).toBe("still the first window");
    expect(first.read(task("b"))?.text).toBe("from the second window");
  });

  it.each(["", "Shared brief"])(
    "does not pair another window's words with a new file in a reply opened on %j",
    (text) => {
      const storage = memoryStorage();
      const first = createComposerDraftStore(() => storage);
      const second = createComposerDraftStore(() => storage);
      const key = reply("card");
      const files = [{ mediaType: "text/plain", name: "notes.txt", part: null, sizeBytes: 3 }];
      if (text) first.update(key, { text });
      first.open(key);
      const close = second.open(key);
      expect(first.update(key, { text: "Check the original" })).toBe(true);
      expect(second.update(key, { files })).toBe(false);
      expect(second.read(key)).toMatchObject({ text: "Check the original", files: [] });

      close();
      second.open(key);
      expect(second.update(key, { files })).toBe(true);
      expect(first.update(key, { text: "Use a different revision" })).toBe(false);
      expect(second.update(key, { text: "Print with my notes" })).toBe(true);
      expect(first.read(key)).toMatchObject({ text: "Print with my notes", files });
    },
  );

  it("shows one person none of another person's or another Deployment's drafts", () => {
    const drafts = createComposerDraftStore(memoryStorage);
    const storage = memoryStorage();
    const shared = createComposerDraftStore(() => storage);
    shared.update(task("mine"), { text: "mine" });
    shared.update(composerDraftKey({ ...scope, userId: "other" }, { kind: "task", draftId: "x" }), {
      text: "theirs",
    });
    shared.update(
      composerDraftKey({ ...scope, deploymentId: "elsewhere" }, { kind: "task", draftId: "y" }),
      { text: "elsewhere" },
    );

    expect(shared.index(scope).tasks.map((row) => row.title)).toEqual(["mine"]);
    expect(drafts.index(scope).tasks).toEqual([]);
  });

  it("does not stop or disturb a key holding characters a key separator could confuse", () => {
    const storage = memoryStorage();
    const drafts = createComposerDraftStore(() => storage);
    const odd = composerDraftKey(
      { deploymentId: "a:b", userId: "c" },
      { kind: "thread", threadId: "t:1" },
    );
    const near = composerDraftKey(
      { deploymentId: "a", userId: "b:c" },
      { kind: "thread", threadId: "t:1" },
    );
    drafts.update(odd, { text: "one" });

    expect(drafts.read(near)).toBeNull();
    expect([...drafts.index({ deploymentId: "a:b", userId: "c" }).replies]).toEqual(["t:1"]);
    expect(drafts.index({ deploymentId: "a", userId: "b:c" }).replies.size).toBe(0);
  });

  it("holds a row still while its composer types, and catches up on leaving", () => {
    const storage = memoryStorage();
    const drafts = createComposerDraftStore(() => storage);
    const redraw = vi.fn();
    drafts.subscribe(redraw);
    const close = drafts.open(task("a"));
    redraw.mockClear();

    drafts.update(task("a"), { text: "typing" });
    drafts.update(task("a"), { text: "typing more" });
    expect(redraw).not.toHaveBeenCalled();

    close();
    expect(redraw).toHaveBeenCalledOnce();
    expect(drafts.index(scope).tasks[0]?.title).toBe("typing more");
  });

  it("shows a reply's mark only while that conversation is not on screen", () => {
    const drafts = createComposerDraftStore(memoryStorage.bind(null));
    const storage = memoryStorage();
    const shared = createComposerDraftStore(() => storage);
    shared.update(reply("thread"), { text: "unsent" });
    expect(shared.index(scope).replies.has("thread")).toBe(true);

    const close = shared.open(reply("thread"));
    expect(shared.index(scope).replies.has("thread")).toBe(false);
    close();
    expect(shared.index(scope).replies.has("thread")).toBe(true);
    expect(drafts.index(scope).replies.size).toBe(0);
  });

  it("orders drafts by the last edit, and opening one is not an edit", () => {
    let clock = 1;
    const storage = memoryStorage();
    const drafts = createComposerDraftStore(
      () => storage,
      () => clock++,
    );
    drafts.update(task("older"), { text: "older" });
    drafts.update(task("newer"), { text: "newer" });

    const close = drafts.open(task("older"));
    drafts.update(task("older"), { text: "older" });
    close();
    expect(drafts.index(scope).tasks.map((row) => row.draftId)).toEqual(["newer", "older"]);

    drafts.update(task("older"), { text: "older, edited" });
    expect(drafts.index(scope).tasks.map((row) => row.draftId)).toEqual(["older", "newer"]);
  });

  it("names a row by its first line, then by what it holds", () => {
    const storage = memoryStorage();
    const drafts = createComposerDraftStore(() => storage);
    const file = { mediaType: "text/plain", name: "notes.txt", part: null, sizeBytes: 1 };
    drafts.update(task("words"), { text: "\n  First line\nSecond line" });
    drafts.update(task("file"), { files: [file] });
    drafts.update(task("files"), { files: [file, file] });

    const titles = new Map(drafts.index(scope).tasks.map((row) => [row.draftId, row.title]));
    expect(titles.get("words")).toBe("First line");
    expect(titles.get("file")).toBe("notes.txt");
    expect(titles.get("files")).toBe("2 files");
  });

  it("does not count a place the draft only picked up by itself as something to keep", () => {
    const storage = memoryStorage();
    const drafts = createComposerDraftStore(() => storage);
    const page = {
      auto: true,
      sessionId: "bsn_00000000-0000-0000-0000-000000000000",
      tabId: "tab",
      title: "A page",
      type: "browser-page",
      url: "https://example.com/",
    } as const;
    drafts.update(task("a"), { places: [page as never] });
    expect(drafts.read(task("a"))).toBeNull();
    drafts.update(task("a"), { places: [{ ...page, auto: false } as never] });
    expect(drafts.read(task("a"))).not.toBeNull();
  });

  it("returns a refused send ahead of what was written since, until the draft is opened", () => {
    const storage = memoryStorage();
    const drafts = createComposerDraftStore(() => storage);
    drafts.update(task("a"), { text: "written since" });
    drafts.handBack(task("a"), {
      edit: (text) => `the refused words\n${text}`,
      reason: "The Host said no.",
    });
    expect(drafts.read(task("a"))).toMatchObject({
      refusal: "The Host said no.",
      text: "the refused words\nwritten since",
    });
    expect(drafts.index(scope).tasks[0]?.refused).toBe(true);

    // An upload finishing while it waits is not the person reading it.
    drafts.update(task("a"), { files: [] });
    expect(drafts.read(task("a"))?.refusal).toBe("The Host said no.");

    drafts.open(task("a"));
    drafts.update(task("a"), { text: "the refused words\nwritten since" });
    expect(drafts.read(task("a"))?.refusal).toBeUndefined();
    expect(drafts.index(scope).tasks[0]?.refused).toBe(false);
  });

  it("saves returned input even when an editor is open", () => {
    const storage = memoryStorage();
    const drafts = createComposerDraftStore(() => storage);
    const receive = vi.fn();
    const close = drafts.open(task("a"), receive);
    const returned = { edit: () => "returned", reason: "Refused." };

    drafts.handBack(task("a"), returned);
    expect(receive).toHaveBeenCalledWith(returned);
    expect(drafts.read(task("a"))?.text).toBe("returned");

    close();
    drafts.handBack(task("a"), returned);
    expect(receive).toHaveBeenCalledOnce();
    expect(drafts.read(task("a"))?.text).toBe("returned");
  });

  it.each(["normal", "early", "late", "write", "queued", "changed", "replaced"])(
    "keeps one copy of the full input across a rewind retry (%s)",
    async (mode) => {
      const storage = memoryStorage();
      const key = reply("chat");
      const reopen = () => createComposerDraftStore(() => storage);
      const store = reopen();
      const held = { name: "notes.txt", mediaType: "text/plain", sizeBytes: 3, part: null };
      const part = {
        type: "artifact",
        name: "plan.txt",
        mediaType: "text/plain",
        artifactId: "plan",
      } as const;
      const phone = {
        type: "phone",
        machineId: createId("device"),
        display: "main",
        name: "Phone",
      } as const;
      const source = {
        id: createId("message"),
        content: [{ type: "text" as const, text: "  Original" }, part, phone],
        quote: {
          messageId: createId("message"),
          threadId: createId("thread"),
          excerpt: "Earlier",
          author: { kind: "human" as const, displayName: "Guest", principalId: "guest" },
        },
      };
      store.update(key, { text: "Unsent", files: [held] });
      const receive = vi.fn();
      store.open(key, receive);
      const first = transactionalComposerDrafts(store, async (record, edit) => {
        expect(record).toBe(`draft-handoff:${key}`);
        if (mode === "early") throw new Error("Aborted");
        if (mode === "changed") reopen().update(key, { text: "Newer" });
        if (mode === "write")
          vi.spyOn(storage, "setItem").mockImplementationOnce(() => {
            throw new Error("Full");
          });
        const receipt = mode === "queued" ? store.read(key)!.revision! : null;
        expect(edit(receipt)).toBe(receipt);
        if (mode === "late") throw new Error("Aborted");
        if (mode === "replaced") reopen().update(key, { text: "Newer" });
      });
      expect(await first.saveRewind(key, source).catch(() => false)).toBe(mode === "normal");
      const received = ["normal", "late", "replaced"].includes(mode);
      expect(receive).toHaveBeenCalledTimes(received ? 1 : 0);
      const after = reopen();
      const newer = mode === "changed" || mode === "replaced";
      const before = after.read(key);
      expect(before?.text).toBe(newer ? "Newer" : received ? "Unsent\n\n  Original" : "Unsent");
      const retry = transactionalComposerDrafts(after, async (_key, edit) => void edit(null));
      if (mode === "replaced") {
        // Someone edited the returned copy. Its marker alone can never justify a cut.
        expect(await retry.saveRewind(key, source)).toBe(false);
        expect(reopen().read(key)).toEqual(before);
        return;
      }
      expect(await retry.saveRewind(key, source)).toBe(true);
      expect(await retry.saveRewind(key, source)).toBe(true);
      expect(reopen().read(key)).toMatchObject({
        text: (newer ? "Newer" : "Unsent") + "\n\n  Original",
        files: [{ part }, held],
        places: [phone],
        quote: { messageId: source.quote.messageId, excerpt: "Earlier", attribution: "Guest" },
      });
    },
  );

  it("does not replace a draft when storage cannot read it or confirm the write", async () => {
    const storage = memoryStorage();
    const key = reply("chat");
    const store = createComposerDraftStore(() => storage);
    const source = {
      id: createId("message"),
      content: [{ type: "text" as const, text: "Original" }],
    };
    store.update(key, { text: "Keep" });
    const get = vi.spyOn(storage, "getItem");
    const drafts = transactionalComposerDrafts(store, async (_key, edit) => {
      edit(null);
      get.mockImplementationOnce(() => {
        throw new Error("Read failed");
      });
    });
    get.mockImplementationOnce(() => {
      throw new Error("Read failed");
    });
    await expect(drafts.saveRewind(key, source)).rejects.toThrow("Read failed");
    expect(store.durableDraft(key)?.text).toBe("Keep");
    await expect(drafts.saveRewind(key, source)).rejects.toThrow("Read failed");
    expect(store.durableDraft(key)?.text).toBe("Keep\n\nOriginal");
  });

  it("restores a file alone once and leaves a conflicting quote untouched", async () => {
    const storage = memoryStorage();
    const key = reply("chat");
    const store = createComposerDraftStore(() => storage);
    const drafts = transactionalComposerDrafts(store, async (_key, edit) => void edit(null));
    const part = {
      type: "artifact" as const,
      name: "plan.txt",
      mediaType: "text/plain",
      artifactId: "plan",
    };
    const fileOnly = { id: createId("message"), content: [part] };
    expect(await drafts.saveRewind(key, fileOnly)).toBe(true);
    expect(await drafts.saveRewind(key, fileOnly)).toBe(true);
    expect(store.durableDraft(key)).toMatchObject({ text: "", files: [{ part }] });
    store.update(key, { quote: { messageId: "kept", excerpt: "Before", attribution: "Guest" } });
    const before = storage.getItem(key);
    expect(
      await drafts.saveRewind(key, {
        id: createId("message"),
        content: [{ type: "text", text: "New quote" }],
        quote: {
          messageId: createId("message"),
          threadId: createId("thread"),
          excerpt: "New",
          author: { kind: "human", displayName: "Guest", principalId: "guest" },
        },
      }),
    ).toBe(false);
    expect(storage.getItem(key)).toBe(before);
  });

  it("does not let an unsaved window overwrite a newer draft written by another window", async () => {
    const storage = memoryStorage();
    let failWrite = false;
    const flaky: DraftStorage = {
      getItem: (key) => storage.getItem(key),
      key: (index) => storage.key(index),
      get length() {
        return storage.length;
      },
      removeItem: (key) => storage.removeItem(key),
      setItem: (key, value) => {
        if (failWrite) throw new DOMException("Full", "QuotaExceededError");
        storage.setItem(key, value);
      },
    };
    const reopen = () => createComposerDraftStore(() => flaky);
    const wrap = (store: ReturnType<typeof createComposerDraftStore>) =>
      transactionalComposerDrafts(store, async (_key, edit) => void edit(null));
    const key = reply("upload-conflict");
    const pendingFile = {
      mediaType: "text/plain",
      name: "draft.txt",
      part: null,
      sizeBytes: 3,
    };
    const readyFile = {
      ...pendingFile,
      part: {
        artifactId: "draft-file",
        mediaType: "text/plain",
        name: "draft.txt",
        sizeBytes: 3,
        type: "artifact" as const,
      },
    };
    const planPart = {
      artifactId: "plan",
      mediaType: "text/plain",
      name: "plan.txt",
      sizeBytes: 9,
      type: "artifact" as const,
    };
    const other = wrap(reopen());
    const editing = wrap(reopen());
    await other.update(key, { text: "Start", files: [pendingFile] });
    const closeOther = other.open(key);
    const editId = other.read(key)!.editId!;

    failWrite = true;
    expect(await other.update(key, { text: "Start typing" }, editId)).toBe(false);
    failWrite = false;
    expect(other.read(key)?.text).toBe("Start typing");
    expect(other.durableDraft(key)?.text).toBe("Start");

    const source = {
      id: createId("message"),
      content: [{ type: "text" as const, text: "  Selected" }, planPart],
    };
    expect(await editing.saveRewind(key, source)).toBe(true);
    const kept = reopen().read(key);
    expect(kept).toMatchObject({
      text: "Start\n\n  Selected",
      rewindMessageIds: [source.id],
    });
    expect(kept?.files.map((file) => file.name)).toEqual(["plan.txt", "draft.txt"]);

    const unsavedRevision = other.read(key)!.revision;
    expect(other.changed(key, other.read(key))).toBe(true);
    expect(await other.update(key, { files: [readyFile] }, editId)).toBe(false);
    expect(await other.update(key, { text: "Start typing!" }, editId)).toBe(false);
    expect(await other.discard(key, unsavedRevision)).toBe("changed");
    expect(await other.clear(key)).toBe(false);
    expect(reopen().read(key)).toEqual(kept);
    closeOther();
  });

  it("rejects rewind retry when only an unrelated substring or earlier identical paragraph remains", async () => {
    const storage = memoryStorage();
    const reopen = () => createComposerDraftStore(() => storage);
    const wrap = (store = reopen()) =>
      transactionalComposerDrafts(store, async (_key, edit) => void edit(null));
    const lateAbort = (store = reopen()) =>
      transactionalComposerDrafts(store, async (_key, edit) => {
        edit(null);
        throw new Error("Aborted");
      });

    // Unrelated substring in the original draft.
    const subKey = reply("substring");
    const subSource = {
      id: createId("message"),
      content: [{ type: "text" as const, text: "proceed" }],
    };
    await wrap().update(subKey, { text: "do not proceed" });
    await expect(lateAbort().saveRewind(subKey, subSource)).rejects.toThrow("Aborted");
    expect(reopen().read(subKey)?.text).toBe("do not proceed\n\nproceed");
    await wrap().update(subKey, { text: "do not proceed" });
    expect(await wrap().saveRewind(subKey, subSource)).toBe(false);
    expect(reopen().read(subKey)?.text).toBe("do not proceed");

    // Pre-existing identical paragraph before the returned copy was deleted.
    const dupKey = reply("dup-paragraph");
    const dupSource = {
      id: createId("message"),
      content: [{ type: "text" as const, text: "proceed" }],
    };
    await wrap().update(dupKey, { text: "proceed" });
    await expect(lateAbort().saveRewind(dupKey, dupSource)).rejects.toThrow("Aborted");
    expect(reopen().read(dupKey)?.text).toBe("proceed\n\nproceed");
    await wrap().update(dupKey, { text: "proceed" });
    expect(await wrap().saveRewind(dupKey, dupSource)).toBe(false);
    expect(reopen().read(dupKey)?.text).toBe("proceed");

    // Trailing newline in the original draft, multi-paragraph body, and file-only rewinds stay verifiable.
    const multiKey = reply("multi-paragraph");
    const multiSource = {
      id: createId("message"),
      content: [{ type: "text" as const, text: "Line one\n\nLine two" }],
    };
    await wrap().update(multiKey, { text: "Unsent\n" });
    expect(await wrap().saveRewind(multiKey, multiSource)).toBe(true);
    expect(reopen().read(multiKey)?.text).toBe("Unsent\n\n\nLine one\n\nLine two");
    expect(await wrap().saveRewind(multiKey, multiSource)).toBe(true);
    await wrap().update(multiKey, { text: "Unsent\n\n\nLine one\n\nLine two!" });
    expect(await wrap().saveRewind(multiKey, multiSource)).toBe(false);

    const fileKey = reply("file-only-note");
    const filePart = {
      type: "artifact" as const,
      artifactId: "plan",
      name: "plan.txt",
      mediaType: "text/plain",
      sizeBytes: 9,
    };
    const fileSource = { id: createId("message"), content: [filePart] };
    await expect(lateAbort().saveRewind(fileKey, fileSource)).rejects.toThrow("Aborted");
    await wrap().update(fileKey, { text: "Note for plan" });
    expect(await wrap().saveRewind(fileKey, fileSource)).toBe(true);
  });

  it.each([false, true])(
    "handles remote clear of an open draft (reserved=%s) without duplicating or dropping unsent words",
    async (reserved) => {
      const storage = memoryStorage();
      const reopen = () => createComposerDraftStore(() => storage);
      const key = reply(`emptied-${String(reserved)}`);
      const source = {
        id: createId("message"),
        content: [{ type: "text" as const, text: "Selected" }],
      };
      const base = reopen();
      const receive = vi.fn();
      const close = base.open(key, receive);
      const first = transactionalComposerDrafts(base, async (_key, edit) => {
        edit(null);
        throw new Error("Aborted");
      });
      const again = transactionalComposerDrafts(base, async (_key, edit) => void edit(null));

      await expect(first.saveRewind(key, source)).rejects.toThrow("Aborted");
      expect(receive).toHaveBeenCalledTimes(1);
      const editId = reopen().read(key)!.editId!;
      expect(reopen().read(key)?.text).toBe("Selected");

      const other = transactionalComposerDrafts(reopen(), async (_key, edit) => void edit(null));
      const closeOther = other.open(key);
      if (reserved) expect(await other.reserveEdit(key, editId)).toBe(editId);
      expect(await other.update(key, { text: "", places: [], quote: null }, editId)).toBe(true);
      closeOther();

      // Exact unedited retry re-saves once under the same editId without a second delivery.
      expect(await again.saveRewind(key, source)).toBe(true);
      expect(receive).toHaveBeenCalledTimes(1);
      expect(reopen().read(key)).toMatchObject({ text: "Selected", editId });
      close();

      // Remote clear while this open window holds unsent words blocks rewinding a different message.
      const unsentKey = reply(`unsent-cleared-${String(reserved)}`);
      const w1Store = reopen();
      const w1Receive = vi.fn();
      const w1 = transactionalComposerDrafts(w1Store, async (_key, edit) => void edit(null));
      await w1.update(unsentKey, { text: "Unsent" });
      const closeW1 = w1Store.open(unsentKey, w1Receive);
      const w2 = transactionalComposerDrafts(reopen(), async (_key, edit) => void edit(null));
      const unsentEditId = w2.read(unsentKey)!.editId!;
      if (reserved) expect(await w2.reserveEdit(unsentKey, unsentEditId)).toBe(unsentEditId);
      expect(await w2.update(unsentKey, { text: "", places: [], quote: null }, unsentEditId)).toBe(
        true,
      );
      expect(await w1.saveRewind(unsentKey, source)).toBe(false);
      expect(w1Receive).not.toHaveBeenCalled();
      expect(reopen().read(unsentKey)?.text ?? "").toBe("");
      closeW1();

      // Same-window empty resets the open editor cleanly so a later rewind succeeds once.
      const sameStore = reopen();
      const sameReceive = vi.fn();
      const sameDrafts = transactionalComposerDrafts(
        sameStore,
        async (_key, edit) => void edit(null),
      );
      const closeSame = sameStore.open(unsentKey, sameReceive);
      expect(await sameDrafts.saveRewind(unsentKey, source)).toBe(true);
      expect(sameReceive).toHaveBeenCalledTimes(1);
      expect(await sameDrafts.update(unsentKey, { text: "", places: [], quote: null })).toBe(true);
      expect(await sameDrafts.saveRewind(unsentKey, source)).toBe(true);
      expect(sameReceive).toHaveBeenCalledTimes(2);
      expect(reopen().read(unsentKey)?.text).toBe("Selected");
      closeSame();
    },
  );

  it.each([false, true])(
    "re-saves an attachment-bearing rewind retry after remote clear (reserved=%s) without duplicating",
    async (reserved) => {
      const storage = memoryStorage();
      const reopen = () => createComposerDraftStore(() => storage);
      const key = reply(`attachment-cleared-${String(reserved)}`);
      const part = {
        type: "artifact" as const,
        artifactId: "plan",
        name: "plan.txt",
        mediaType: "text/plain",
        sizeBytes: 9,
      };
      const phone = {
        type: "phone" as const,
        machineId: createId("device"),
        display: "main",
        name: "Phone",
      };
      const source = {
        id: createId("message"),
        content: [{ type: "text" as const, text: "Selected" }, part, phone],
      };
      const base = reopen();
      const receive = vi.fn();
      const close = base.open(key, receive);
      const first = transactionalComposerDrafts(base, async (_key, edit) => {
        edit(null);
        throw new Error("Aborted");
      });
      const again = transactionalComposerDrafts(base, async (_key, edit) => void edit(null));

      await expect(first.saveRewind(key, source)).rejects.toThrow("Aborted");
      expect(receive).toHaveBeenCalledTimes(1);
      const editId = reopen().read(key)!.editId!;

      const other = transactionalComposerDrafts(reopen(), async (_key, edit) => void edit(null));
      if (reserved) expect(await other.reserveEdit(key, editId)).toBe(editId);
      expect(
        await other.update(key, { text: "", files: [], places: [], quote: null }, editId),
      ).toBe(true);

      expect(await again.saveRewind(key, source)).toBe(true);
      expect(receive).toHaveBeenCalledTimes(1);
      expect(reopen().read(key)).toMatchObject({
        text: "Selected",
        editId,
        files: [{ part }],
        places: [phone],
      });
      close();
    },
  );

  it("blocks empty writePick removal after failed removeItem when another window wrote, while clearAll still clears", async () => {
    const storage = memoryStorage();
    let failRemove = false;
    const flaky: DraftStorage = {
      getItem: (key) => storage.getItem(key),
      key: (index) => storage.key(index),
      get length() {
        return storage.length;
      },
      removeItem: (key) => {
        if (failRemove) throw new DOMException("Denied", "SecurityError");
        storage.removeItem(key);
      },
      setItem: (key, value) => storage.setItem(key, value),
    };
    const reopen = () => createComposerDraftStore(() => flaky);
    const wrap = (store = reopen()) =>
      transactionalComposerDrafts(store, async (_key, edit) => void edit(null));
    const key = reply("pick-remove-race");
    const w1 = wrap();
    const w2 = wrap();
    await w1.update(key, { text: "Draft" });
    failRemove = true;
    expect(await w1.update(key, { text: "" })).toBe(false);
    failRemove = false;

    const source = {
      id: createId("message"),
      content: [{ type: "text" as const, text: "Selected" }],
    };
    expect(await w2.saveRewind(key, source)).toBe(true);
    const kept = reopen().read(key);
    expect(kept?.text).toBe("Draft\n\nSelected");

    expect(await w1.writePick(key, undefined, undefined)).toBe(false);
    expect(reopen().read(key)).toEqual(kept);

    // Positive controls: sign-out clearAll still removes all drafts, and ordinary pick removal works.
    await w1.clearAll();
    expect(reopen().read(key)).toBeNull();
    const pick = { freshContext: true as const };
    expect(await w2.writePick(key, pick, undefined)).toBe(true);
    expect(reopen().read(key)?.pick).toEqual(pick);
    expect(await w2.writePick(key, undefined, pick)).toBe(true);
    expect(reopen().read(key)).toBeNull();
  });

  it("verifies rechecked attachment sizeBytes and preserves rewind markers across merged restores", async () => {
    const storage = memoryStorage();
    const reopen = () => createComposerDraftStore(() => storage);
    const wrap = (store = reopen()) =>
      transactionalComposerDrafts(store, async (_key, edit) => void edit(null));
    const lateAbort = (store = reopen()) =>
      transactionalComposerDrafts(store, async (_key, edit) => {
        edit(null);
        throw new Error("Aborted");
      });

    // Attachment stored without sizeBytes, then populated by recheck before retry.
    const sizeKey = reply("rechecked-size");
    const partWithoutSize = {
      type: "artifact" as const,
      artifactId: "plan",
      name: "plan.txt",
      mediaType: "text/plain",
    };
    const sizeSource = {
      id: createId("message"),
      content: [{ type: "text" as const, text: "Check" }, partWithoutSize],
    };
    await expect(lateAbort().saveRewind(sizeKey, sizeSource)).rejects.toThrow("Aborted");
    expect(
      await wrap().update(sizeKey, {
        files: [
          {
            mediaType: "text/plain",
            name: "plan.txt",
            part: { ...partWithoutSize, sizeBytes: 42 },
            sizeBytes: 42,
          },
        ],
      }),
    ).toBe(true);
    expect(await wrap().saveRewind(sizeKey, sizeSource)).toBe(true);
    // Negative control: when source specifies sizeBytes, a mismatched size still fails verification.
    expect(
      await wrap().saveRewind(sizeKey, {
        ...sizeSource,
        content: [
          { type: "text" as const, text: "Check" },
          { ...partWithoutSize, sizeBytes: 9 },
        ],
      }),
    ).toBe(false);

    // Merging a recovered outbox send via restore() keeps rewind markers so retry does not double.
    const mergeKey = reply("outbox-merge");
    const mergeSource = {
      id: createId("message"),
      content: [{ type: "text" as const, text: "Selected" }],
    };
    await expect(lateAbort().saveRewind(mergeKey, mergeSource)).rejects.toThrow("Aborted");
    const held = reopen().read(mergeKey)!;
    const above = (text: string) => `Queued words\n\n${text}`;
    expect(
      reopen().restore(
        mergeKey,
        {
          text: above(held.text),
          files: held.files,
          places: held.places,
          editId: held.editId,
          quote: held.quote,
          updatedAt: Date.now(),
          recoveredSendKeys: ["queued-1"],
        },
        { edit: above },
      ),
    ).toBe(true);
    expect(await wrap().saveRewind(mergeKey, mergeSource)).toBe(true);
    expect(reopen().read(mergeKey)?.text).toBe("Queued words\n\nSelected");
  });

  it("moves all a draft holds under another's words, once however often it is asked", async () => {
    const storage = memoryStorage();
    const receipts = new Map<string, string>();
    const drafts = transactionalComposerDrafts(
      createComposerDraftStore(() => storage),
      async (key, edit) => void edit(receipts.get(key) ?? null),
    );
    const phone = {
      display: "main",
      machineId: createId("device"),
      name: "Phone",
      type: "phone",
    } as const;
    const named = { mediaType: "text/plain", name: "plan.txt", sizeBytes: 4 };
    const file = { ...named, part: { ...named, artifactId: "plan", type: "artifact" } as const };
    const quote = { attribution: "Ada", excerpt: "At 8.", messageId: "message" };
    await drafts.update(task("manager"), {
      files: [file],
      places: [phone],
      quote,
      text: "And my hiring",
    });
    await drafts.update(reply("chat"), { text: "Dinner?" });
    const move = () =>
      drafts.move(task("manager"), reply("chat"), (held, written) => `${held}\n\n${written}`);
    // While the chat's own words are being sent, they are not the ones to add to.
    const handoff = `draft-handoff:${reply("chat")}`;
    receipts.set(handoff, drafts.read(reply("chat"))!.revision!);
    expect(await move()).toBe(false);
    expect(drafts.read(task("manager"))?.text).toBe("And my hiring");
    receipts.delete(handoff);
    expect(await Promise.all([move(), move()])).toEqual([true, false]);
    expect(drafts.read(reply("chat"))).toMatchObject({
      files: [file],
      places: [phone],
      quote,
      text: "Dinner?\n\nAnd my hiring",
    });
    expect(drafts.read(task("manager"))).toBeNull();
  });

  it("moves a draft to an empty place, and to one of its own beside other words", async () => {
    const storage = memoryStorage();
    const drafts = transactionalComposerDrafts(
      createComposerDraftStore(() => storage),
      async (_key, edit) => void edit(null),
    );
    const moves = (from: string) =>
      drafts.moveApart(reply(from), task("home"), task(`own-${from}`));
    await drafts.update(reply("first"), { text: "And tell Ada" });
    await drafts.update(reply("second"), { text: "And tell Ben" });
    expect(await moves("first")).toBe(true);
    expect(await moves("second")).toBe(true);
    expect(await moves("second")).toBe(false);
    expect(drafts.read(task("home"))?.text).toBe("And tell Ada");
    expect(drafts.read(task("own-second"))?.text).toBe("And tell Ben");
    expect(drafts.read(reply("first"))).toBeNull();
    expect(drafts.read(reply("second"))).toBeNull();
  });

  it("lays a discarded draft back exactly as it was", () => {
    const storage = memoryStorage();
    const drafts = createComposerDraftStore(() => storage);
    drafts.update(task("a"), { text: "keep me" });
    const discarded = drafts.read(task("a"));
    drafts.clear(task("a"));
    expect(drafts.index(scope).tasks).toEqual([]);

    drafts.restore(task("a"), discarded!);
    expect(drafts.read(task("a"))).toEqual(discarded);
  });

  it("keeps a draft for this window when storage refuses it, and says so", () => {
    const storage = memoryStorage();
    storage.setItem = () => {
      throw new DOMException("Full", "QuotaExceededError");
    };
    const drafts = createComposerDraftStore(() => storage);

    expect(drafts.update(task("a"), { text: "unsaved" })).toBe(false);
    expect(drafts.read(task("a"))?.text).toBe("unsaved");
    expect(drafts.index(scope).tasks.map((row) => row.title)).toEqual(["unsaved"]);
  });

  it("keeps saying a draft is unsaved until storage takes it", () => {
    const storage = memoryStorage();
    const setItem = storage.setItem;
    const files = [{ mediaType: "text/plain", name: "notes.txt", part: null, sizeBytes: 3 }];
    const other = createComposerDraftStore(() => storage);
    other.update(task("a"), { text: "saved", files });
    storage.setItem = () => {
      throw new DOMException("Full", "QuotaExceededError");
    };
    const drafts = createComposerDraftStore(() => storage);
    expect(drafts.update(task("a"), { text: "unsaved" })).toBe(false);
    expect(other.read(task("a"))).toMatchObject({ text: "saved", files });
    expect(drafts.read(task("a"))).toMatchObject({ text: "unsaved", files });

    expect(drafts.update(task("a"), { text: "unsaved" })).toBe(false);

    storage.setItem = setItem;
    expect(drafts.update(task("a"), { text: "unsaved" })).toBe(true);
    expect(storage.getItem(task("a"))).toContain("unsaved");
    expect(other.read(task("a"))).toEqual(drafts.read(task("a")));
  });

  it("works with no storage at all", () => {
    const drafts = createComposerDraftStore(() => {
      throw new Error("Storage is disabled.");
    });
    expect(drafts.update(task("a"), { text: "words" })).toBe(false);
    expect(drafts.read(task("a"))?.text).toBe("words");
    expect(drafts.index(scope).tasks).toHaveLength(1);
  });

  it("reads a damaged entry as no draft, and leaves everything else alone", () => {
    const storage = memoryStorage();
    const drafts = createComposerDraftStore(() => storage);
    drafts.update(task("good"), { text: "good" });
    storage.setItem(task("bad"), "{not json");
    storage.setItem(task("wrong"), JSON.stringify({ text: 7 }));

    expect(drafts.read(task("bad"))).toBeNull();
    expect(drafts.read(task("wrong"))).toBeNull();
    expect(drafts.index(scope).tasks.map((row) => row.draftId)).toEqual(["good"]);
  });

  it("keeps the words when what surrounds them no longer parses", () => {
    const storage = memoryStorage();
    const drafts = createComposerDraftStore(() => storage);
    storage.setItem(
      task("old"),
      JSON.stringify({
        files: [{ shape: "from another release" }],
        places: [{ type: "something-new" }],
        quote: { from: "another release" },
        text: "the words",
        updatedAt: 1,
      }),
    );
    expect(drafts.read(task("old"))).toMatchObject({ files: [], quote: null, text: "the words" });
  });

  it("forgets every draft on signing out, and nothing that is not a draft", () => {
    const storage = memoryStorage();
    storage.setItem("opensteer:pending-send:v1:keep", "kept");
    const drafts = createComposerDraftStore(() => storage);
    drafts.update(task("a"), { text: "a" });
    drafts.update(composerDraftKey({ ...scope, userId: "other" }, { kind: "task", draftId: "b" }), {
      text: "b",
    });

    drafts.clearAll();

    expect(storage.length).toBe(1);
    expect(storage.getItem("opensteer:pending-send:v1:keep")).toBe("kept");
  });
});
