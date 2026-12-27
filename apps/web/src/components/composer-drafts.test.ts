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
    storage.setItem = () => {
      throw new DOMException("Full", "QuotaExceededError");
    };
    const drafts = createComposerDraftStore(() => storage);
    drafts.update(task("a"), { text: "unsaved" });

    expect(drafts.update(task("a"), { text: "unsaved" })).toBe(false);

    storage.setItem = setItem;
    expect(drafts.update(task("a"), { text: "unsaved" })).toBe(true);
    expect(storage.getItem(task("a"))).toContain("unsaved");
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
