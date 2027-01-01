import { clientLoginId, clientScopeKey } from "@opensteer/client/connections";
import type { StoredMessage } from "@opensteer/client/host";
import { MemoryPrivateFilesystem } from "@opensteer/client/test-support";
import {
  BrowserPageContentPartSchema,
  createId,
  ModelSelectionSchema,
  PlaceContentPartSchema,
  messageTextPartMaxLength,
} from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import {
  createThreadDraftStore,
  newTaskDraftKey,
  sameDraftSummary,
  threadDraftKey,
  threadDraftRevision,
  type ThreadDraftStore,
} from "./thread-drafts.js";

const filePath = "/private/drafts.json";
const deploymentId = "dep_0192f4a1-1111-4000-8000-000000000001";
const userId = "usr_0192f4a1-aaaa-4000-8000-00000000000a";
const otherUserId = "usr_0192f4a1-bbbb-4000-8000-00000000000b";
const threadId = "thr_0192f4a1-2222-4000-8000-000000000002";
const otherThreadId = "thr_0192f4a1-3333-4000-8000-000000000003";
/** Words holding an inline reference: drafts and sends keep its Markdown byte for byte. */
const referenced = `Compare with [Fix \\[login\\] 🦊](opensteer:${otherThreadId}) first`;
const page = BrowserPageContentPartSchema.parse({
  sessionId: "bsn_0192f4a1-6666-4000-8000-000000000006",
  tabId: "tab-1",
  title: "Flights to Tokyo",
  type: "browser-page",
  url: "https://example.com/flights",
});
const phone = PlaceContentPartSchema.parse({
  display: "main",
  machineId: "rnr_0192f4a1-7777-4000-8000-000000000007",
  name: "Pixel",
  type: "phone",
});

/** A device that can be made to refuse writes, the way a full one does. */
class FlakyFilesystem extends MemoryPrivateFilesystem {
  failWrites = false;

  override async writeFileAtomic(path: string, content: Uint8Array | string): Promise<void> {
    if (this.failWrites) throw new Error("This device has no space left.");
    await super.writeFileAtomic(path, content);
  }
}

function open(
  privateFiles: MemoryPrivateFilesystem = new FlakyFilesystem(),
  currentCopy?: (saved: string) => string,
) {
  return {
    drafts: createThreadDraftStore({
      ...(currentCopy ? { currentCopy } : {}),
      filePath,
      now: () => new Date("2026-09-14T12:00:00.000Z"),
      privateFiles,
      saveRetryDelaysMs: [0],
    }),
    privateFiles,
  };
}

const scopeOf = (viewerId: string, login = "login") => ({
  authorityKey: "host",
  deploymentId,
  viewerId,
  loginId: clientLoginId(login),
});
const scope = scopeOf(userId);
/** What an earlier release had in flight here, as the outbox takes it over. */
const inFlight = async (drafts: ThreadDraftStore, viewerId = userId) =>
  (await drafts.legacyMessages.load(scopeOf(viewerId))).map(({ command }) => command);
/** A new task on its way or refused, as the outbox holds it. */
const startRow = (
  revision: { readonly text: string; readonly key?: string },
  extra: Partial<Extract<StoredMessage["command"], { type: "thread.start" }>> = {},
): StoredMessage => ({
  localId: revision.key ?? "start",
  createdAt: new Date().toISOString(),
  order: 1,
  phase: "restoring",
  attempted: false,
  command: {
    type: "thread.start",
    idempotencyKey: revision.key ?? "start",
    environmentId,
    execution,
    content: [{ type: "text", text: revision.text }],
    ...extra,
  } as StoredMessage["command"],
});
const environmentId = createId("environment");
const execution = {
  accessMode: "approval-required" as const,
  harnessInstanceId: createId("harnessInstance"),
  modelSelection: ModelSelectionSchema.parse({
    modelId: "model-1",
    options: {},
    providerId: "provider-1",
  }),
};
const pick = {
  selection: {
    environmentId,
    harnessInstanceId: execution.harnessInstanceId,
    modelSelection: execution.modelSelection,
  },
  accessMode: execution.accessMode,
};

describe("createThreadDraftStore", () => {
  it("shows the latest edit to a remounted composer while disk writes are waiting", async () => {
    const ready = Promise.withResolvers<void>();
    class DelayedFilesystem extends MemoryPrivateFilesystem {
      override async writeFileAtomic(path: string, content: Uint8Array | string): Promise<void> {
        await ready.promise;
        await super.writeFileAtomic(path, content);
      }
    }
    const { drafts, privateFiles } = open(new DelayedFilesystem());
    await drafts.load();
    const first = drafts.writeDraft(deploymentId, userId, threadId, "first edit");
    const second = drafts.writeDraft(deploymentId, userId, threadId, referenced);
    expect(drafts.readDraft(deploymentId, userId, threadId)?.text).toBe(referenced);
    ready.resolve();
    await Promise.all([first, second]);
    const relaunched = open(privateFiles).drafts;
    await relaunched.load();
    expect(relaunched.readDraft(deploymentId, userId, threadId)?.text).toBe(referenced);
  });

  it("keeps the queued message’s fresh start and places, and refuses only another quote", async () => {
    const { drafts } = open();
    const firstQuote = "msg_0192f4a1-1111-4000-8000-000000000001";
    const draftQuote = "msg_0192f4a1-2222-4000-8000-000000000002";
    await drafts.writeDraft(deploymentId, userId, threadId, "current draft");
    await drafts.writeDraftQuote(deploymentId, userId, threadId, {
      messageId: draftQuote,
      attribution: "Current",
      excerpt: "Current",
    });
    await drafts.writeDraftPlaces(deploymentId, userId, threadId, [page]);
    const restore = (quotedMessageId: string, tabId: string) =>
      drafts.restoreMessage(scope, {
        localId: "waiting",
        createdAt: new Date().toISOString(),
        order: 1,
        phase: "waiting",
        attempted: false,
        command: {
          type: "thread.sendMessage",
          delivery: "queue",
          idempotencyKey: "waiting",
          freshContext: true,
          threadId,
          quotedMessageId,
          content: [
            { type: "text", text: "queued" },
            { ...page, tabId },
          ],
        } as StoredMessage["command"],
      });
    await expect(restore(firstQuote, page.tabId)).resolves.toBe("occupied");
    expect(drafts.readDraft(deploymentId, userId, threadId)).toMatchObject({
      text: "current draft",
      quote: { messageId: draftQuote },
      places: [page],
    });
    // Another page is another place: both stand, the draft's first.
    await expect(restore(draftQuote, "another-tab")).resolves.toBe("restored");
    expect(drafts.readDraft(deploymentId, userId, threadId)).toMatchObject({
      text: "queued\n\ncurrent draft",
      pick: { freshContext: true },
      quote: { messageId: draftQuote },
      places: [page, { ...page, tabId: "another-tab" }],
    });
  });

  it("finds a draft's copies where the phone keeps them after an update", async () => {
    const { drafts, privateFiles } = open();
    const file = (name: string, localUri: string | null) => ({
      attachmentId: `att:${name}`,
      localUri,
      mediaType: "image/jpeg",
      name,
      sizeBytes: 4,
      status: "ready" as const,
    });
    await drafts.writeDraftAttachments(deploymentId, userId, threadId, [
      file("beach.jpg", "file:///old/beach.draft"),
      file("held.jpg", null),
    ]);
    const saved = drafts.readDraft(deploymentId, userId, threadId)!;
    const updated = open(privateFiles, (uri) => uri.replace("/old/", "/new/")).drafts;
    await updated.load();
    const draft = updated.readDraft(deploymentId, userId, threadId)!;
    expect(draft.attachments?.map(({ localUri }) => localUri)).toEqual([
      "file:///new/beach.draft",
      null,
    ]);
    // The same words and files, so a send already under way still settles this draft.
    expect(draft.revision).toBe(saved.revision);
  });

  it("has a refused message's files checked again, and trusts those of one that never went", async () => {
    const { drafts } = open();
    const file = {
      type: "artifact",
      artifactId: "att_0192f4a1-1111-4000-8000-000000000001",
      mediaType: "text/plain",
      name: "hours.txt",
      sizeBytes: 4,
    };
    const row = startRow({ text: "Plan a day" });
    const held = {
      ...row,
      command: { ...row.command, content: [...row.command.content, file] },
      localAttachmentUris: ["file:///hours.draft"],
    } as StoredMessage;
    const key = newTaskDraftKey("home");
    const restored = async (entry: StoredMessage) => {
      await drafts.discardDraft(deploymentId, userId, key);
      await drafts.restoreMessage(scope, entry);
      return drafts.readDraft(deploymentId, userId, key)?.attachments;
    };
    expect(await restored(held)).toMatchObject([
      { attachmentId: file.artifactId, localUri: "file:///hours.draft", status: "ready" },
    ]);
    expect(await restored({ ...held, rejection: { code: "rejected" } })).toMatchObject([
      { attachmentId: file.artifactId, localUri: "file:///hours.draft", status: "staged" },
    ]);
  });

  it("puts a refused new task back in Home's draft in one write, its pick and places with it", async () => {
    const privateFiles = new FlakyFilesystem();
    const { drafts } = open(privateFiles);
    const key = newTaskDraftKey("home");
    const row = startRow({ text: referenced });
    const content = [...row.command.content, page];
    const refused = { ...row, command: { ...row.command, content } } as StoredMessage;
    privateFiles.failWrites = true;
    await expect(drafts.restoreMessage(scope, refused)).rejects.toThrow();
    const reopened = open(privateFiles).drafts;
    await reopened.load();
    expect(reopened.readDraft(deploymentId, userId, key)).toBeNull();
    privateFiles.failWrites = false;
    await expect(
      reopened.restoreMessage(scope, refused, undefined, pick.selection.environmentId),
    ).resolves.toBe("restored");
    expect(reopened.readDraft(deploymentId, userId, key)).toMatchObject({
      pick,
      places: [page],
      text: referenced,
    });
    // Told twice, it is there once, and the pick made since is the one that stands.
    const next = { ...pick, accessMode: "auto" as const };
    await reopened.writePick(deploymentId, userId, key, next, pick);
    await expect(
      reopened.restoreMessage(scope, refused, undefined, pick.selection.environmentId),
    ).resolves.toBe("restored");
    expect(reopened.readDraft(deploymentId, userId, key)).toMatchObject({
      pick: next,
      text: referenced,
    });
  });

  it("keeps a pick with its draft over a restart, apart from what the draft says", async () => {
    const { drafts, privateFiles } = open();
    await drafts.load();
    await drafts.writePick(deploymentId, userId, threadId, pick, undefined);
    // Alone it is kept, but nothing is written yet.
    expect([...drafts.readDraftSummary(deploymentId, userId).threadIds]).toEqual([]);
    await drafts.writeDraft(deploymentId, userId, threadId, "Use this one");
    const revision = threadDraftRevision(drafts.readDraft(deploymentId, userId, threadId))!;
    const relaunched = open(privateFiles).drafts;
    await relaunched.load();
    expect(relaunched.readDraft(deploymentId, userId, threadId)?.pick).toEqual(pick);

    // A pick from an older screen changes nothing, and none of them is a new revision.
    const next = { ...pick, accessMode: "auto" as const };
    await relaunched.writePick(deploymentId, userId, threadId, next, undefined);
    expect(relaunched.readDraft(deploymentId, userId, threadId)?.pick).toEqual(pick);
    await relaunched.writePick(deploymentId, userId, threadId, next, pick);
    expect(threadDraftRevision(relaunched.readDraft(deploymentId, userId, threadId))).toBe(
      revision,
    );
    // Picked again after Send read it, it is the next message's.
    await expect(relaunched.consume(deploymentId, userId, threadId, revision, pick)).resolves.toBe(
      true,
    );
    expect(relaunched.readDraft(deploymentId, userId, threadId)).toMatchObject({
      pick: next,
      text: "",
    });
  });

  it("keeps the chosen reply on its revision while the next quote is visible", async () => {
    const { drafts, privateFiles } = open();
    await drafts.load();
    const quote = { attribution: "Agent", excerpt: "First", messageId: createId("message") };
    const later = { ...quote, excerpt: "Later", messageId: createId("message") };
    await drafts.writeDraft(deploymentId, userId, threadId, "Send me");
    await drafts.writeDraftQuote(deploymentId, userId, threadId, quote);
    const source = drafts.readDraft(deploymentId, userId, threadId);
    const revision = threadDraftRevision(source)!;
    const release = drafts.holdReplyQuote(deploymentId, userId, threadId)!;
    expect(drafts.holdReplyQuote(deploymentId, userId, threadId)).toBeNull();
    const remove = drafts.writeDraftQuote(deploymentId, userId, threadId, null);
    const change = drafts.writeDraftQuote(deploymentId, userId, threadId, later);
    expect(drafts.readDraft(deploymentId, userId, threadId)?.quote).toEqual(later);
    expect(await drafts.readSavedDraft(deploymentId, userId, threadId)).toEqual(source);
    await drafts.bindSend(scope, threadId, revision);
    expect(await drafts.consume(deploymentId, userId, threadId, revision, undefined)).toBe(true);
    // Reopen at the handoff, before the composer has run its cleanup.
    const reopened = open(privateFiles).drafts;
    await reopened.load();
    release();
    await Promise.all([remove, change]);
    expect(reopened.readDraft(deploymentId, userId, threadId)).toMatchObject({
      text: "",
      quote: later,
    });
  });

  it("retries the sent revision and its next quote together after storage recovers", async () => {
    const files = new FlakyFilesystem();
    const { drafts } = open(files);
    await drafts.load();
    await drafts.writeDraft(deploymentId, userId, threadId, "Sent words");
    await drafts.writePick(deploymentId, userId, threadId, pick, undefined);
    const revision = threadDraftRevision(drafts.readDraft(deploymentId, userId, threadId))!;
    const release = drafts.holdReplyQuote(deploymentId, userId, threadId)!;
    const quote = { attribution: "Agent", excerpt: "Next", messageId: createId("message") };
    const change = expect(
      drafts.writeDraftQuote(deploymentId, userId, threadId, quote),
    ).rejects.toThrow("no space");
    await drafts.bindSend(scope, threadId, revision);
    files.failWrites = true;
    await expect(drafts.consume(deploymentId, userId, threadId, revision, pick)).rejects.toThrow(
      "no space",
    );
    release();
    await change;
    expect(drafts.readDraft(deploymentId, userId, threadId)).toMatchObject({ text: "", quote });
    // Until the new write succeeds, only the outbox's original key can be retried on disk.
    const old = open(files).drafts;
    await old.load();
    expect(threadDraftRevision(old.readDraft(deploymentId, userId, threadId))).toBe(revision);
    files.failWrites = false;
    const later = { ...quote, messageId: createId("message") };
    await drafts.writeDraftQuote(deploymentId, userId, threadId, later);
    const reopened = open(files).drafts;
    await reopened.load();
    const saved = reopened.readDraft(deploymentId, userId, threadId);
    expect(saved).toMatchObject({ text: "", quote: later });
    expect(saved?.pick).toBeUndefined();
  });

  it.each(["discard", "sign out"])("forgets a delayed quote on %s", async (kind) => {
    const { drafts, privateFiles } = open();
    await drafts.load();
    await drafts.writeDraft(deploymentId, userId, threadId, "A reply");
    const release = drafts.holdReplyQuote(deploymentId, userId, threadId)!;
    const change = drafts.writeDraftQuote(deploymentId, userId, threadId, {
      messageId: createId("message"),
      attribution: "Agent",
      excerpt: "Later",
    });
    const write = privateFiles.writeFileAtomic.bind(privateFiles);
    vi.spyOn(privateFiles, "writeFileAtomic").mockImplementationOnce(async (...args) => {
      release();
      await write(...args);
    });
    if (kind === "discard") await drafts.discardDraft(deploymentId, userId, threadId);
    else await drafts.clearScope!({ only: deploymentId });
    await change;
    const reopened = open(privateFiles).drafts;
    await reopened.load();
    expect(reopened.readDraft(deploymentId, userId, threadId)).toBeNull();
    expect(drafts.readDraft(deploymentId, userId, threadId)).toBeNull();
  });

  it("clears only the revision that was sent, only once that is written down", async () => {
    const privateFiles = new FlakyFilesystem();
    const { drafts } = open(privateFiles);
    await drafts.load();
    await drafts.writeDraft(deploymentId, userId, threadId, "send me");
    const revision = threadDraftRevision(drafts.readDraft(deploymentId, userId, threadId))!;
    await drafts.bindSend(scope, threadId, revision);
    // The outbox may hold it already, so no other sign-in sends the same words again.
    await expect(drafts.bindSend(scopeOf(userId, "another"), threadId, revision)).rejects.toThrow(
      /another sign-in/u,
    );
    privateFiles.failWrites = true;
    await expect(
      drafts.consume(deploymentId, userId, threadId, revision, undefined),
    ).rejects.toThrow(/no space/u);
    expect(drafts.readDraft(deploymentId, userId, threadId)?.text).toBe("send me");
    privateFiles.failWrites = false;
    await drafts.writeDraft(deploymentId, userId, threadId, "send me too");
    await expect(drafts.consume(deploymentId, userId, threadId, revision, undefined)).resolves.toBe(
      false,
    );
    expect(drafts.readDraft(deploymentId, userId, threadId)?.text).toBe("send me too");
  });

  it("never exposes one signed-in user's draft or pending work to another", async () => {
    const { drafts } = open();
    await drafts.load();
    await drafts.writeDraft(deploymentId, userId, otherThreadId, "private draft");
    await drafts.writeDraftPlaces(deploymentId, userId, otherThreadId, [page]);

    expect(drafts.readDraft(deploymentId, otherUserId, otherThreadId)).toBeNull();
  });

  it("keeps the places put on a draft through edits and a restart, until they are removed or sent", async () => {
    const { drafts, privateFiles } = open();
    await drafts.load();
    const written = drafts.writeDraftPlaces(deploymentId, userId, threadId, [page, phone]);
    expect(drafts.readDraft(deploymentId, userId, threadId)?.places).toEqual([page, phone]);
    await written;
    await drafts.writeDraft(deploymentId, userId, threadId, "Which is cheapest?");
    await drafts.writeDraftQuote(deploymentId, userId, threadId, null);
    await drafts.writeDraftAttachments(deploymentId, userId, threadId, []);

    const relaunched = open(privateFiles).drafts;
    await relaunched.load();
    expect(relaunched.readDraft(deploymentId, userId, threadId)).toMatchObject({
      places: [page, phone],
      text: "Which is cheapest?",
    });
    // The words go; places alone are still a draft.
    await relaunched.writeDraft(deploymentId, userId, threadId, "");
    expect(relaunched.readDraft(deploymentId, userId, threadId)?.places).toEqual([page, phone]);
    await relaunched.writeDraftPlaces(deploymentId, userId, threadId, []);
    expect(relaunched.readDraft(deploymentId, userId, threadId)).toBeNull();

    await relaunched.writeDraftPlaces(deploymentId, userId, threadId, [page]);
    const revision = threadDraftRevision(relaunched.readDraft(deploymentId, userId, threadId))!;
    await relaunched.consume(deploymentId, userId, threadId, revision, undefined);
    expect(relaunched.readDraft(deploymentId, userId, threadId)).toBeNull();
  });

  it("reads a draft's single page and a held message's page, saved by an earlier release, as places", async () => {
    const privateFiles = new MemoryPrivateFilesystem();
    const draftKey = `${deploymentId}:${userId}:${threadId}`;
    const startKey = `${deploymentId}:${userId}:${otherThreadId}`;
    await privateFiles.writeFileAtomic(
      filePath,
      JSON.stringify({
        drafts: {
          [draftKey]: { page, text: "About this", updatedAt: "2026-09-14T11:00:00.000Z", userId },
        },
        pending: {
          [startKey]: {
            browserPage: page,
            createdAt: "2026-09-14T11:00:00.000Z",
            delivery: "queue",
            idempotencyKey: "message:legacy",
            text: "",
            threadId: otherThreadId,
            userId,
          },
        },
        schemaVersion: 4,
      }),
    );
    const { drafts } = open(privateFiles);
    await drafts.load();
    const draft = drafts.readDraft(deploymentId, userId, threadId)!;
    expect(draft).toMatchObject({ places: [page], text: "About this" });
    expect(draft).not.toHaveProperty("page");
    expect(await inFlight(drafts)).toMatchObject([{ content: [page] }]);
    // The next write keeps only the new field.
    await drafts.writeDraft(deploymentId, userId, threadId, "About these");
    const saved = new TextDecoder().decode((await privateFiles.readFile(filePath, 1_000_000))!);
    expect(saved).not.toContain('"page"');
    expect(saved).not.toContain('"browserPage"');
    expect(JSON.parse(saved).drafts[draftKey].places).toEqual([page]);
  });

  it("moves what an earlier release had in flight to the outbox, every field as it was sent", async () => {
    const files = [
      { type: "artifact", artifactId: "att-first", name: "a.png", mediaType: "image/png" },
      { type: "artifact", artifactId: "att-second", name: "b.txt", mediaType: "text/plain" },
    ];
    const createdAt = "2026-09-14T11:00:00.000Z";
    const start = {
      accessMode: "full-access",
      environmentId,
      folder: "/Users/person/acme",
      generateTitle: true,
      harnessInstanceId: execution.harnessInstanceId,
      idempotencyKey: "thread:saved",
      modelSelection: execution.modelSelection,
      title: "Saved task",
    };
    const home = newTaskDraftKey("home");
    const saved = (command: object) => ({ createdAt, userId, ...command });
    const quotedMessageId = "msg_0192f4a1-4444-4000-8000-000000000004";
    const privateFiles = new MemoryPrivateFilesystem();
    const write = (pending: Record<string, object>) =>
      privateFiles.writeFileAtomic(
        filePath,
        JSON.stringify({ drafts: {}, pending, schemaVersion: 4 }),
      );
    await write({
      [`${deploymentId}:${userId}:${threadId}`]: saved({
        attachments: files,
        compaction: "compactFirst",
        idempotencyKey: "message:abc",
        localUris: ["file:///private/drafts/photo.draft", null],
        quotedMessageId,
        text: referenced,
        threadId,
      }),
      [`${deploymentId}:${userId}:${home}`]: saved({
        idempotencyKey: "message:unmade",
        start,
        text: "Plan the trip",
        threadId: home,
      }),
    });
    const { drafts } = open(privateFiles);
    await drafts.load();
    const rows = await drafts.legacyMessages.load(scope);
    expect(rows[0]?.localAttachmentUris).toEqual(["file:///private/drafts/photo.draft", null]);
    expect(rows.map(({ command }) => command)).toEqual([
      {
        type: "thread.sendMessage",
        compaction: "compactFirst",
        content: [{ type: "text", text: referenced }, ...files],
        delivery: "queue",
        idempotencyKey: "message:abc",
        quotedMessageId,
        threadId,
      },
      {
        type: "thread.start",
        content: [{ type: "text", text: "Plan the trip" }],
        environmentId,
        execution: {
          accessMode: "full-access",
          harnessInstanceId: execution.harnessInstanceId,
          modelSelection: execution.modelSelection,
        },
        folder: "/Users/person/acme",
        idempotencyKey: "message:unmade",
      },
    ]);
    expect(await inFlight(drafts, otherUserId)).toEqual([]);
    await drafts.legacyMessages.remove(scope, "message:abc");
    const relaunched = open(privateFiles).drafts;
    await relaunched.load();
    expect(await inFlight(relaunched)).toHaveLength(1);

    await write({
      [`${deploymentId}:${userId}:${home}`]: saved({
        idempotencyKey: "message:folder",
        start: { ...start, folder: "~/x" },
        text: "Plan the trip",
        threadId: home,
      }),
    });
    const earlier = open(privateFiles).drafts;
    await earlier.load();
    expect(await inFlight(earlier)).toMatchObject([{ type: "thread.start", folder: "~/x" }]);

    // The Host had made this one's task: only its first message is still owed.
    await write({
      [`${deploymentId}:${userId}:${home}`]: saved({
        idempotencyKey: "message:made",
        start,
        startedThreadId: otherThreadId,
        text: "Plan the trip",
        threadId: home,
      }),
    });
    const made = open(privateFiles).drafts;
    await made.load();
    expect(await inFlight(made)).toEqual([
      expect.objectContaining({ type: "thread.sendMessage", threadId: otherThreadId }),
    ]);
  });

  it("does not expose unattributed version two state to either signed-in user", async () => {
    const privateFiles = new FlakyFilesystem();
    privateFiles.put(
      filePath,
      JSON.stringify({
        drafts: {
          [`${deploymentId}:${threadId}`]: {
            text: "from the previous release",
            updatedAt: "2026-09-14T12:00:00.000Z",
          },
        },
        pending: {
          [`${deploymentId}:${threadId}`]: {
            createdAt: "2026-09-14T11:00:00.000Z",
            idempotencyKey: "message:legacy",
            text: "unacknowledged legacy message",
            threadId,
          },
        },
        schemaVersion: 2,
      }),
    );
    const { drafts } = open(privateFiles);
    await drafts.load();

    for (const viewer of [userId, otherUserId]) {
      expect(drafts.readDraft(deploymentId, viewer, threadId)).toBeNull();
      expect(await inFlight(drafts, viewer)).toEqual([]);
    }
  });

  it("retries a failed draft save, then says it is unsaved and keeps the words until one lands", async () => {
    let refusals = 1;
    class RefusingFilesystem extends MemoryPrivateFilesystem {
      override async writeFileAtomic(path: string, content: Uint8Array | string): Promise<void> {
        if (refusals > 0) {
          refusals -= 1;
          throw new Error("This device has no space left.");
        }
        await super.writeFileAtomic(path, content);
      }
    }
    const { drafts, privateFiles } = open(new RefusingFilesystem());
    await drafts.load();

    // One refusal: the retry saves it, so a relaunch finds the words.
    await drafts.writeDraft(deploymentId, userId, threadId, "first words");
    expect(drafts.readDraftUnsaved(deploymentId, userId, threadId)).toBe(false);
    const relaunched = open(privateFiles).drafts;
    await relaunched.load();
    expect(relaunched.readDraft(deploymentId, userId, threadId)?.text).toBe("first words");

    // Every attempt refused: the words stay on screen and the store says so.
    refusals = Number.POSITIVE_INFINITY;
    await expect(drafts.writeDraft(deploymentId, userId, threadId, "newer words")).rejects.toThrow(
      /no space/u,
    );
    expect(drafts.readDraft(deploymentId, userId, threadId)?.text).toBe("newer words");
    expect(drafts.readDraftUnsaved(deploymentId, userId, threadId)).toBe(true);
    // A later edit still pending keeps saying so instead of flickering clear.
    const later = drafts.writeDraft(deploymentId, userId, threadId, "newest words");
    expect(drafts.readDraftUnsaved(deploymentId, userId, threadId)).toBe(true);
    refusals = 0;
    await later;
    expect(drafts.readDraftUnsaved(deploymentId, userId, threadId)).toBe(false);
    const again = open(privateFiles).drafts;
    await again.load();
    expect(again.readDraft(deploymentId, userId, threadId)?.text).toBe("newest words");
  });

  it("recovers the write queue after a failure instead of rejecting everything after it", async () => {
    const privateFiles = new FlakyFilesystem();
    const { drafts } = open(privateFiles);
    await drafts.load();
    privateFiles.failWrites = true;

    await expect(drafts.writeDraft(deploymentId, userId, threadId, "one")).rejects.toThrow(
      /no space/u,
    );

    privateFiles.failWrites = false;
    await drafts.writeDraft(deploymentId, userId, threadId, "two");

    const relaunched = open(privateFiles).drafts;
    await relaunched.load();
    expect(relaunched.readDraft(deploymentId, userId, threadId)?.text).toBe("two");
  });

  it("keeps a paste over the file limit on screen without blocking other tasks", async () => {
    const { drafts, privateFiles } = open();
    await drafts.load();
    const paste = "字".repeat(3_500_000);
    await drafts.writeDraft(deploymentId, userId, threadId, "Previously saved");
    const large = drafts.writeDraft(deploymentId, userId, threadId, paste, { debounce: true });
    // The warning is immediate, before the debounced write even begins.
    expect(drafts.readDraftUnsaved(deploymentId, userId, threadId)).toBe(true);
    const other = drafts.writeDraft(deploymentId, userId, otherThreadId, "Keep these words");
    await Promise.all([large, other]);
    expect(drafts.readDraftUnsaved(deploymentId, userId, threadId)).toBe(true);
    expect(drafts.readDraft(deploymentId, userId, threadId)?.text === paste).toBe(true);
    expect(drafts.readDraftUnsaved(deploymentId, userId, otherThreadId)).toBe(false);
    const reopened = open(privateFiles).drafts;
    await reopened.load();
    expect(reopened.readDraft(deploymentId, userId, otherThreadId)?.text).toBe("Keep these words");
    expect(reopened.readDraft(deploymentId, userId, threadId)?.text).toBe("Previously saved");

    await drafts.writeDraft(deploymentId, userId, threadId, "Shortened");
    expect(drafts.readDraftUnsaved(deploymentId, userId, threadId)).toBe(false);
    const shortened = open(privateFiles).drafts;
    await shortened.load();
    expect(shortened.readDraft(deploymentId, userId, threadId)?.text).toBe("Shortened");
  });

  it("forgets an unsaved oversized paste when discarded or signed out", async () => {
    const { drafts } = open();
    await drafts.load();
    const paste = "x".repeat(10 * 1_024 * 1_024 + 1);
    for (const discard of [
      () => drafts.discardDraft(deploymentId, userId, threadId),
      () => drafts.clearScope!({ only: deploymentId }),
    ]) {
      await drafts.writeDraft(deploymentId, userId, threadId, paste);
      expect(drafts.readDraftUnsaved(deploymentId, userId, threadId)).toBe(true);
      await discard();
      expect(drafts.readDraft(deploymentId, userId, threadId)).toBeNull();
      expect(drafts.readDraftUnsaved(deploymentId, userId, threadId)).toBe(false);
    }
  });

  it("never loses a draft to a newer one", async () => {
    const { drafts } = open();
    await drafts.load();
    await Promise.all(
      Array.from({ length: 60 }, (_, index) =>
        drafts.writeDraft(deploymentId, userId, `thread-${index}`, `draft ${index}`),
      ),
    );
    expect(drafts.readDraft(deploymentId, userId, "thread-0")?.text).toBe("draft 0");
    expect(drafts.readDraft(deploymentId, userId, "thread-59")?.text).toBe("draft 59");
  });

  it("refuses out loud once the file is full, keeping every draft already saved", async () => {
    // Escaping doubles a quote on disk, so these leave less room than one more.
    const full = '"'.repeat(16_000);
    const saved = Object.fromEntries(
      Array.from({ length: 325 }, (_, index) => [
        `${deploymentId}:${userId}:thread-${index}`,
        { text: full, updatedAt: "2026-09-14T12:00:00.000Z", userId },
      ]),
    );
    const privateFiles = new MemoryPrivateFilesystem();
    await privateFiles.writeFileAtomic(
      filePath,
      JSON.stringify({ drafts: saved, pending: {}, schemaVersion: 4 }),
    );
    const { drafts } = open(privateFiles);
    await drafts.load();

    await expect(drafts.writeDraft(deploymentId, userId, "one-more", full)).rejects.toThrow(
      "storage limit",
    );
    // The words stay in the composer that could not save them.
    expect(drafts.readDraft(deploymentId, userId, "one-more")?.text).toBe(full);
    const relaunched = open(privateFiles).drafts;
    await relaunched.load();
    expect(relaunched.readDraft(deploymentId, userId, "thread-0")?.text).toBe(full);
    expect(relaunched.readDraft(deploymentId, userId, "one-more")).toBeNull();
  });

  it("keeps a long paste whole, even when it needs shortening before send", async () => {
    const { drafts, privateFiles } = open();
    await drafts.load();
    const paste = `${"word ".repeat(messageTextPartMaxLength / 5 - 1)}end`;
    await drafts.writeDraft(deploymentId, userId, threadId, paste);
    const relaunched = open(privateFiles).drafts;
    await relaunched.load();
    expect(relaunched.readDraft(deploymentId, userId, threadId)?.text === paste).toBe(true);

    const tooLong = paste.repeat(2) + " Keep this last line.";
    await relaunched.writeDraft(deploymentId, userId, threadId, tooLong);
    expect(relaunched.readDraft(deploymentId, userId, threadId)?.text).toHaveLength(tooLong.length);
    const reopened = open(privateFiles).drafts;
    await reopened.load();
    expect(reopened.readDraft(deploymentId, userId, threadId)?.text === tooLong).toBe(true);
    await reopened.writeDraft(deploymentId, userId, threadId, "Shortened");
    expect(reopened.readDraft(deploymentId, userId, threadId)?.text).toBe("Shortened");
  });

  it("loses drafts rather than the app when the file cannot be read", async () => {
    const { privateFiles } = open();
    privateFiles.put(filePath, "{not json");
    const drafts = open(privateFiles).drafts;
    await drafts.load();

    expect(drafts.readDraft(deploymentId, userId, threadId)).toBeNull();
    await drafts.writeDraft(deploymentId, userId, threadId, "fresh");
    expect(drafts.readDraft(deploymentId, userId, threadId)?.text).toBe("fresh");
  });
});

/**
 * The previous release (schema 3) could hold a steering decision: an answer to
 * an approval and the message that followed it, saved before either was sent.
 * The message's key was only ever handed to the Host after the decision had
 * been answered and the message claimed, so a held record's message key is
 * one the Host has never seen. Typing no longer answers an approval.
 */
describe("new-task drafts", () => {
  const first = "0192f4a1-7777-4000-8000-000000000007";
  const second = "0192f4a1-8888-4000-8000-000000000008";
  const summary = (store: ReturnType<typeof open>["drafts"]) =>
    store.readDraftSummary(deploymentId, userId);

  it("keeps the Linux target through a relaunch and a refused send, but never another draft", async () => {
    const { drafts, privateFiles } = open();
    await drafts.load();
    const key = newTaskDraftKey("home");
    const target = { environmentId, scope: clientScopeKey(scope)! };
    await drafts.writeDraft(deploymentId, userId, key, referenced);
    const before = threadDraftRevision(drafts.readDraft(deploymentId, userId, key));
    await drafts.writeWorkspaceTarget(deploymentId, userId, key, target);
    expect(threadDraftRevision(drafts.readDraft(deploymentId, userId, key))).not.toBe(before);
    await drafts.writeDraftPlaces(deploymentId, userId, key, [page]);
    const reopened = open(privateFiles).drafts;
    await reopened.load();
    expect(reopened.readDraft(deploymentId, userId, key)?.workspaceTarget).toEqual(target);
    expect(reopened.readDraft(deploymentId, otherUserId, key)).toBeNull();
    expect(reopened.readDraft("other", userId, key)).toBeNull();
    // Edit puts an earlier task's words above these; the computer chosen for the draft stands.
    await reopened.restoreMessage(scope, startRow({ text: "Refused before" }));
    expect(reopened.readDraft(deploymentId, userId, key)).toMatchObject({
      workspaceTarget: target,
      text: `Refused before\n\n${referenced}`,
      places: [page],
    });
    await reopened.discardDraft(deploymentId, userId, key);
    await reopened.writeDraft(deploymentId, userId, key, "Fresh task");
    expect(reopened.readDraft(deploymentId, userId, key)?.workspaceTarget).toBeUndefined();
  });

  it("restores Home and drops unreachable new-task drafts and pending files", async () => {
    const { drafts, privateFiles } = open();
    await drafts.load();
    await drafts.writeDraft(deploymentId, userId, newTaskDraftKey("home"), "Home words");
    await drafts.writeDraft(deploymentId, userId, newTaskDraftKey(first), "Obsolete");
    await drafts.writeDraftAttachments(deploymentId, userId, newTaskDraftKey(first), [
      {
        attachmentId: null,
        localUri: "file:///draft-old",
        mediaType: "image/png",
        name: "old.png",
        sizeBytes: 3,
        status: "staged",
      },
    ]);
    await drafts.writeDraft(deploymentId, userId, newTaskDraftKey("home"), "Home words");
    await drafts.writeDraft(deploymentId, userId, threadId, "Task reply");
    // An earlier release had two new tasks in flight, one from a draft nothing can reach any more.
    const held = (draftId: string, message: object) => ({
      [`${deploymentId}:${userId}:${newTaskDraftKey(draftId)}`]: {
        createdAt: "2026-09-14T11:00:00.000Z",
        start: {
          accessMode: "full-access",
          environmentId,
          harnessInstanceId: execution.harnessInstanceId,
          idempotencyKey: "thread:saved",
          modelSelection: execution.modelSelection,
          title: "Saved task",
        },
        text: "Held",
        threadId: newTaskDraftKey(draftId),
        userId,
        ...message,
      },
    });
    const file = JSON.parse(
      new TextDecoder().decode((await privateFiles.readFile(filePath, 10 * 1024 * 1024))!),
    );
    await privateFiles.writeFileAtomic(
      filePath,
      JSON.stringify({
        ...file,
        pending: {
          ...held(second, {
            attachments: [
              { type: "artifact", artifactId: "art_old", mediaType: "image/png", name: "old.png" },
            ],
            idempotencyKey: "pending-old",
            localUris: ["file:///pending-old"],
          }),
          ...held("home", { idempotencyKey: "pending-home" }),
        },
      }),
    );
    const forgetDraftFiles = vi.fn();
    const relaunched = createThreadDraftStore({
      filePath,
      now: () => new Date(),
      privateFiles,
      forgetDraftFiles,
    });
    await relaunched.load();
    expect(relaunched.readDraft(deploymentId, userId, newTaskDraftKey("home"))?.text).toBe(
      "Home words",
    );
    expect((await inFlight(relaunched)).map(({ idempotencyKey }) => idempotencyKey)).toEqual([
      "pending-home",
    ]);
    expect(relaunched.readDraft(deploymentId, userId, newTaskDraftKey(first))).toBeNull();
    expect(relaunched.readDraft(deploymentId, userId, threadId)?.text).toBe("Task reply");
    expect(forgetDraftFiles.mock.calls).toEqual([
      [{ deploymentId, userId, kind: "new-task", draftId: first }, ["file:///draft-old"]],
      [{ deploymentId, userId, kind: "new-task", draftId: second }, ["file:///pending-old"]],
    ]);
    expect(
      new TextDecoder().decode((await privateFiles.readFile(filePath, 10 * 1024 * 1024))!),
    ).not.toContain(`new-task:${first}`);
    expect(
      new TextDecoder().decode((await privateFiles.readFile(filePath, 10 * 1024 * 1024))!),
    ).not.toContain(`new-task:${second}`);
  });

  it("keeps a manager being set up through a relaunch, apart from the new task", async () => {
    const { drafts, privateFiles } = open();
    await drafts.load();
    const home = newTaskDraftKey("home");
    const manager = newTaskDraftKey("manager");
    const file = {
      attachmentId: null,
      localUri: "file:///hiring.draft",
      mediaType: "image/png",
      name: "hiring.png",
      sizeBytes: 3,
      status: "staged" as const,
    };
    await drafts.writeDraft(deploymentId, userId, home, "Plan the offsite");
    await drafts.writeDraftPlaces(deploymentId, userId, home, [page]);
    await drafts.writeDraft(deploymentId, userId, manager, "Run my hiring");
    await drafts.writeDraftPlaces(deploymentId, userId, manager, [phone]);
    await drafts.writeDraftAttachments(deploymentId, userId, manager, [file]);
    const forgetDraftFiles = vi.fn();
    const relaunched = createThreadDraftStore({
      filePath,
      now: () => new Date(),
      privateFiles,
      forgetDraftFiles,
    });
    await relaunched.load();
    const task = relaunched.readDraft(deploymentId, userId, home);
    expect(task).toMatchObject({ text: "Plan the offsite", places: [page] });
    expect(task).not.toHaveProperty("attachments");
    expect(relaunched.readDraft(deploymentId, userId, manager)).toMatchObject({
      text: "Run my hiring",
      places: [phone],
      attachments: [file],
    });
    expect(relaunched.readDraft(deploymentId, otherUserId, manager)).toBeNull();
    expect(relaunched.readDraft("other", userId, manager)).toBeNull();
    expect(forgetDraftFiles).not.toHaveBeenCalled();
  });

  it("puts a manager's refused start back in the manager's draft, and a task's in the task's", async () => {
    const { drafts } = open();
    await drafts.load();
    const words = (draftId: string) =>
      drafts.readDraft(deploymentId, userId, newTaskDraftKey(draftId))?.text;
    await drafts.writeDraft(deploymentId, userId, newTaskDraftKey("home"), "Half a task");
    await drafts.restoreMessage(scope, startRow({ text: "Hey!", key: "chat" }, { chat: true }));
    expect(words("home")).toBe("Half a task");
    expect(words("manager")).toBe("Hey!");
    await drafts.restoreMessage(scope, startRow({ text: "Plan it", key: "task" }));
    expect(words("home")).toBe("Plan it\n\nHalf a task");
    expect(words("manager")).toBe("Hey!");
  });

  it("forgets a discarded draft for good, and only that draft", async () => {
    const files = new FlakyFilesystem();
    const { drafts } = open(files);
    await drafts.load();
    const key = newTaskDraftKey(first);
    await drafts.writeDraft(deploymentId, userId, key, "Saved");
    await drafts.writeDraft(deploymentId, userId, newTaskDraftKey(second), "Kept");
    files.failWrites = true;
    await drafts.writeDraft(deploymentId, userId, key, "Never saved").catch(() => undefined);
    await expect(drafts.discardDraft(deploymentId, userId, key)).rejects.toThrow();
    expect(drafts.readDraft(deploymentId, userId, key)?.text).toBe("Never saved");
    files.failWrites = false;

    await drafts.discardDraft(deploymentId, userId, key);
    expect(drafts.readDraft(deploymentId, userId, key)).toBeNull();
    expect(drafts.readDraft(deploymentId, userId, newTaskDraftKey(second))?.text).toBe("Kept");
  });

  it("notifies the new-task draft owner of recovered dictation without changing thread draft presence", async () => {
    const { drafts } = open();
    await drafts.load();
    const key = newTaskDraftKey("home");
    const full = "a".repeat(messageTextPartMaxLength);
    await drafts.writeDraft(deploymentId, userId, key, full);
    const changed = vi.fn();
    const subscribedKey = threadDraftKey(deploymentId, userId, key);
    const unsubscribe = drafts.subscribeKey(subscribedKey, changed);
    const target = drafts.captureEdit(deploymentId, userId, key);
    expect(await drafts.keepDictation(target, full, `${full} extra`, "extra")).toBe(false);
    expect(drafts.readDictatedText(deploymentId, userId, key)).toEqual({
      text: "extra",
      unsaved: false,
    });
    expect(changed).toHaveBeenCalledOnce();
    unsubscribe();
    expect([...drafts.readDraftSummary(deploymentId, userId).threadIds]).toEqual([]);
  });

  it("shows the sidebar nothing new for a keystroke or another reader", async () => {
    const { drafts } = open();
    await drafts.load();
    const key = newTaskDraftKey(first);
    await drafts.writeDraft(deploymentId, userId, threadId, "An unsent reply");
    await drafts.writeDraft(deploymentId, userId, key, "A new task");
    await drafts.writeDraft(deploymentId, otherUserId, otherThreadId, "Theirs");
    await drafts.writeDraft("dep_other", userId, newTaskDraftKey(second), "Elsewhere");
    const before = summary(drafts);
    expect([...before.threadIds]).toEqual([threadId]);

    await drafts.writeDraft(deploymentId, userId, threadId, "An unsent reply, longer");
    await drafts.writeDraft(deploymentId, userId, key, "A new task\nwith a second line");
    expect(sameDraftSummary(before, summary(drafts))).toBe(true);

    await drafts.writeDraft(deploymentId, userId, key, "A new task, retitled");
    expect(sameDraftSummary(before, summary(drafts))).toBe(true);
    await drafts.writeDraft(deploymentId, userId, threadId, "");
    expect(summary(drafts).threadIds.size).toBe(0);
  });
});

describe("a draft file from the release that steered approvals", () => {
  const entryKey = `${deploymentId}:${userId}:${threadId}`;
  const requestId = "req_0192f4a1-4444-4000-8000-000000000004";
  const heldSteer = {
    createdAt: "2026-09-14T11:00:00.000Z",
    draftText: "  do this instead  ",
    idempotencyKey: "request:original",
    messageIdempotencyKey: "message:original",
    optionId: "reject",
    requestId,
    text: "do this instead",
    threadId,
    userId,
  };

  function previousRelease(file: {
    readonly drafts?: Record<string, unknown>;
    readonly pending?: Record<string, unknown>;
    readonly pendingSteers?: Record<string, unknown>;
  }): MemoryPrivateFilesystem {
    const privateFiles = new FlakyFilesystem();
    privateFiles.put(
      filePath,
      JSON.stringify({
        drafts: file.drafts ?? {},
        pending: file.pending ?? {},
        pendingSteers: file.pendingSteers ?? {},
        schemaVersion: 3,
      }),
    );
    return privateFiles;
  }

  it("decodes a held message for review under its original key", async () => {
    const privateFiles = previousRelease({
      drafts: {
        [entryKey]: { text: heldSteer.draftText, updatedAt: heldSteer.createdAt, userId },
      },
      pendingSteers: { [entryKey]: heldSteer },
    });
    const { drafts } = open(privateFiles);
    await drafts.load();

    expect(await inFlight(drafts)).toEqual([
      {
        content: [{ text: heldSteer.text, type: "text" }],
        delivery: "queue",
        idempotencyKey: heldSteer.messageIdempotencyKey,
        threadId,
        type: "thread.sendMessage",
      },
    ]);
    // The words are the message now; showing them in the field too would
    // invite sending them twice.
    expect(drafts.readDraft(deploymentId, userId, threadId)).toBeNull();
  });

  it("never keeps the approval decision, on disk or anywhere it could be replayed", async () => {
    const privateFiles = previousRelease({ pendingSteers: { [entryKey]: heldSteer } });
    const { drafts } = open(privateFiles);
    await drafts.load();
    // Any write saves the file in the current form.
    await drafts.writeDraft(deploymentId, userId, otherThreadId, "elsewhere");

    const saved = privateFiles.text(filePath) ?? "";
    expect(JSON.parse(saved)).toMatchObject({ schemaVersion: 4 });
    expect(saved).not.toContain("pendingSteers");
    expect(saved).not.toContain(heldSteer.idempotencyKey);
    expect(saved).not.toContain(requestId);
    expect(saved).not.toContain(heldSteer.optionId);

    const relaunched = open(privateFiles).drafts;
    await relaunched.load();
    expect(await inFlight(relaunched)).toMatchObject([
      { idempotencyKey: heldSteer.messageIdempotencyKey },
    ]);
  });

  it("brings the same message back if the app is closed before the upgrade is saved", async () => {
    const privateFiles = previousRelease({ pendingSteers: { [entryKey]: heldSteer } });
    const first = open(privateFiles).drafts;
    await first.load();
    const second = open(privateFiles).drafts;
    await second.load();

    expect(await inFlight(second)).toHaveLength(1);
    expect(await inFlight(second)).toEqual(await inFlight(first));
  });

  it("keeps words typed after the held message in the draft", async () => {
    const privateFiles = previousRelease({
      drafts: { [entryKey]: { text: "newer draft", updatedAt: heldSteer.createdAt, userId } },
      pendingSteers: { [entryKey]: heldSteer },
    });
    const { drafts } = open(privateFiles);
    await drafts.load();

    expect(await inFlight(drafts)).toMatchObject([{ content: [{ text: heldSteer.text }] }]);
    expect(drafts.readDraft(deploymentId, userId, threadId)?.text).toBe("newer draft");
  });

  it("leaves held words with the files and quote saved beside them, for the person to send", async () => {
    const quote = { attribution: "Opensteer", excerpt: "Earlier", messageId: "msg-quoted" };
    const attachments = [
      {
        attachmentId: "att-ready",
        localUri: null,
        mediaType: "text/plain",
        name: "notes.txt",
        sizeBytes: 4,
        status: "ready",
      },
    ];
    const privateFiles = previousRelease({
      drafts: {
        [entryKey]: {
          attachments,
          quote,
          text: heldSteer.draftText,
          updatedAt: heldSteer.createdAt,
          userId,
        },
      },
      pendingSteers: { [entryKey]: heldSteer },
    });
    const { drafts } = open(privateFiles);
    await drafts.load();

    // Sent alone they would lose what they were meant to go with, so nothing
    // is owed and the draft stays as it was.
    expect(await inFlight(drafts)).toEqual([]);
    expect(drafts.readDraft(deploymentId, userId, threadId)).toEqual({
      attachments,
      quote,
      text: heldSteer.draftText,
      updatedAt: heldSteer.createdAt,
      userId,
    });
    await drafts.writeDraft(deploymentId, userId, otherThreadId, "elsewhere");
    expect(privateFiles.text(filePath)).not.toContain(heldSteer.idempotencyKey);
    expect(privateFiles.text(filePath)).not.toContain(heldSteer.messageIdempotencyKey);
  });

  it("loses a file the previous release could not have written rather than the app", async () => {
    // Release 3 saved only words it was about to send: trimmed, never blank.
    const privateFiles = previousRelease({
      drafts: { [entryKey]: { text: "kept?", updatedAt: heldSteer.createdAt, userId } },
      pendingSteers: { [entryKey]: { ...heldSteer, draftText: "   ", text: "   " } },
    });
    const { drafts } = open(privateFiles);
    await expect(drafts.load()).resolves.toBeUndefined();

    expect(await inFlight(drafts)).toEqual([]);
    expect(drafts.readDraft(deploymentId, userId, threadId)).toBeNull();
  });

  it("never hands one person's held message to another", async () => {
    const privateFiles = previousRelease({ pendingSteers: { [entryKey]: heldSteer } });
    const { drafts } = open(privateFiles);
    await drafts.load();

    expect(await inFlight(drafts, otherUserId)).toEqual([]);
    expect(drafts.readDraft(deploymentId, otherUserId, threadId)).toBeNull();
  });

  it("keeps a previous release's pending message when signing out before migration", async () => {
    const owed = {
      createdAt: heldSteer.createdAt,
      idempotencyKey: "message:reading",
      text: "Summarize the course readings",
      threadId,
      userId,
    };
    const privateFiles = previousRelease({ pending: { [entryKey]: owed } });
    const { drafts } = open(privateFiles);
    await drafts.load();
    const before = await inFlight(drafts);
    expect(before).toHaveLength(1);
    await drafts.clearScope!({ except: new Set() });
    const reopened = open(privateFiles).drafts;
    await reopened.load();
    expect(await inFlight(reopened)).toEqual(before);
  });

  it("decodes a previous message with its exact content, quote and files", async () => {
    // As the previous release wrote it: each file in the order its schema
    // names the fields, which is also the order it dispatched them in.
    const owed = {
      attachments: [
        {
          type: "artifact",
          artifactId: "att-first",
          name: "first.png",
          mediaType: "image/png",
          sizeBytes: 12,
        },
        { type: "artifact", artifactId: "att-second", name: "second.txt", mediaType: "text/plain" },
      ],
      createdAt: "2026-09-14T10:00:00.000Z",
      idempotencyKey: "message:owed",
      localUris: ["file:///private/drafts/first.draft", null],
      quotedMessageId: "msg_0192f4a1-5555-4000-8000-000000000005",
      text: "compare these",
      threadId,
      userId,
    };
    const privateFiles = previousRelease({ pending: { [entryKey]: owed } });
    const { drafts } = open(privateFiles);
    await drafts.load();

    expect(await inFlight(drafts)).toEqual([
      {
        content: [{ text: "compare these", type: "text" }, ...owed.attachments],
        delivery: "queue",
        idempotencyKey: "message:owed",
        quotedMessageId: owed.quotedMessageId,
        threadId,
        type: "thread.sendMessage",
      },
    ]);
  });

  it("keeps a stored steering delivery unchanged for review", async () => {
    const owed = {
      createdAt: "2026-09-14T10:00:00.000Z",
      delivery: "steer",
      idempotencyKey: "message:steer",
      text: "change course",
      threadId,
      userId,
    };
    const privateFiles = previousRelease({ pending: { [entryKey]: owed } });
    const { drafts } = open(privateFiles);
    await drafts.load();

    expect(await inFlight(drafts)).toEqual([
      {
        content: [{ text: "change course", type: "text" }],
        delivery: "steer",
        idempotencyKey: "message:steer",
        threadId,
        type: "thread.sendMessage",
      },
    ]);
  });
});

it("keeps the original flush pending until a mid-write edit is on disk", async () => {
  const files = new MemoryPrivateFilesystem();
  const write = files.writeFileAtomic.bind(files);
  const firstStarted = Promise.withResolvers<void>();
  const secondStarted = Promise.withResolvers<void>();
  const firstRelease = Promise.withResolvers<void>();
  const secondRelease = Promise.withResolvers<void>();
  const writes = vi
    .spyOn(files, "writeFileAtomic")
    .mockImplementationOnce(async (path, data) => {
      firstStarted.resolve();
      await firstRelease.promise;
      await write(path, data);
    })
    .mockImplementationOnce(async (path, data) => {
      secondStarted.resolve();
      await secondRelease.promise;
      await write(path, data);
    });
  const { drafts } = open(files);
  await drafts.load();
  const firstEdit = drafts.writeDraft(deploymentId, userId, threadId, "first");
  const firstFinished = vi.fn();
  const firstFlush = drafts.flush().then(firstFinished);
  await firstStarted.promise;
  const secondEdit = drafts.writeDraft(deploymentId, userId, otherThreadId, "second");
  const finished = vi.fn();
  const secondFlush = drafts.flush().then(finished);
  firstRelease.resolve();
  await Promise.all([firstEdit, secondStarted.promise]);
  expect(firstFinished).not.toHaveBeenCalled();
  expect(finished).not.toHaveBeenCalled();
  const firstOnDisk = open(files).drafts;
  await firstOnDisk.load();
  expect(firstOnDisk.readDraft(deploymentId, userId, threadId)?.text).toBe("first");
  expect(firstOnDisk.readDraft(deploymentId, userId, otherThreadId)).toBeNull();
  secondRelease.resolve();
  await Promise.all([firstFlush, secondEdit, secondFlush]);
  expect(writes).toHaveBeenCalledTimes(2);
  const bothOnDisk = open(files).drafts;
  await bothOnDisk.load();
  expect(bothOnDisk.readDraft(deploymentId, userId, threadId)?.text).toBe("first");
  expect(bothOnDisk.readDraft(deploymentId, userId, otherThreadId)?.text).toBe("second");
});

it("refuses a stale completion without writing, even when the disk is full", async () => {
  const files = new FlakyFilesystem();
  const { drafts } = open(files);
  await drafts.load();
  const target = drafts.captureEdit(deploymentId, userId, threadId);
  await drafts.discardDraft(deploymentId, userId, threadId);
  const writes = vi.spyOn(files, "writeFileAtomic");
  files.failWrites = true;
  const change = vi.fn(() => ({ text: "stale" }));
  await expect(drafts.completeEdit(target, change)).resolves.toBe(false);
  await expect(drafts.flush()).resolves.toBeUndefined();
  expect(change).not.toHaveBeenCalled();
  expect(writes).not.toHaveBeenCalled();
});

it("keeps accepted optimistic edits when a following stale completion is refused", async () => {
  const { drafts, privateFiles } = open();
  await drafts.load();
  const target = drafts.captureEdit(deploymentId, userId, threadId);
  await drafts.discardDraft(deploymentId, userId, threadId);
  const writes = vi.spyOn(privateFiles, "writeFileAtomic");
  const edit = drafts.writeDraft(deploymentId, userId, otherThreadId, "keep this");
  await expect(drafts.completeEdit(target, () => ({ text: "stale" }))).resolves.toBe(false);
  await edit;
  expect(writes).toHaveBeenCalledTimes(1);
  const reopened = open(privateFiles).drafts;
  await reopened.load();
  expect(reopened.readDraft(deploymentId, userId, otherThreadId)?.text).toBe("keep this");
});

it("skips disk writes and resolves earlier unchanged edits when completeEdit rejects a draft limit", async () => {
  const { drafts, privateFiles } = open();
  await drafts.load();
  await drafts.writeDraft(deploymentId, userId, threadId, "same");
  await drafts.flush();
  const target = drafts.captureEdit(deploymentId, userId, threadId);
  const writes = vi.spyOn(privateFiles, "writeFileAtomic");
  const unchanged = drafts.writeDraft(deploymentId, userId, threadId, "same");
  const rejected = drafts.completeEdit(target, () => ({
    text: "a".repeat(messageTextPartMaxLength + 1),
  }));
  await expect(rejected).rejects.toThrow("The combined draft exceeds its limit.");
  await expect(unchanged).resolves.toBeUndefined();
  await expect(drafts.flush()).resolves.toBeUndefined();
  expect(writes).not.toHaveBeenCalled();
});

it("retries draft hydration after a transient startup read refusal", async () => {
  const { drafts: writer, privateFiles } = open();
  await writer.load();
  await writer.writeDraft(deploymentId, userId, threadId, "saved before restart");
  await writer.flush();

  const readSpy = vi
    .spyOn(privateFiles, "readFile")
    .mockRejectedValueOnce(new Error("Protected data is unavailable."));
  const { drafts: reopened } = open(privateFiles);
  await expect(reopened.load()).rejects.toThrow("Protected data is unavailable.");
  await reopened.load();
  expect(readSpy).toHaveBeenCalledTimes(2);
  expect(reopened.readDraft(deploymentId, userId, threadId)?.text).toBe("saved before restart");
});

it("releases abandoned key versions, keeping live subscriptions and monotonic versions", async () => {
  const { drafts } = open();
  await drafts.load();
  const entryKey = threadDraftKey(deploymentId, userId, threadId);
  const unsubscribe = drafts.subscribeKey(entryKey, vi.fn());
  const edit = drafts.writeDraft(deploymentId, userId, threadId, "first");
  await drafts.flush();
  await edit;
  const firstVersion = drafts.getKeyVersion(entryKey);
  await drafts.discardDraft(deploymentId, userId, threadId);
  const discardedVersion = drafts.getKeyVersion(entryKey);
  expect(discardedVersion).toBeGreaterThan(firstVersion);
  unsubscribe();
  expect(drafts.getKeyVersion(entryKey)).toBe(0);

  const recreated = drafts.writeDraft(deploymentId, userId, threadId, "second");
  expect(drafts.getKeyVersion(entryKey)).toBeGreaterThan(discardedVersion);
  await drafts.flush();
  await recreated;
  await drafts.discardDraft(deploymentId, userId, threadId);
  expect(drafts.getKeyVersion(entryKey)).toBe(0);
});

it("rejects a flush on exhausted retries and retries the same generation on the next flush", async () => {
  const files = new FlakyFilesystem();
  const { drafts } = open(files);
  await drafts.load();
  files.failWrites = true;
  const edit = drafts.writeDraft(deploymentId, userId, threadId, "hold these words");
  const flush = drafts.flush();
  for (const result of await Promise.allSettled([edit, flush]))
    expect(result).toMatchObject({
      status: "rejected",
      reason: { message: expect.stringContaining("no space") },
    });
  expect(drafts.readDraftUnsaved(deploymentId, userId, threadId)).toBe(true);
  await expect(drafts.flush()).rejects.toThrow("no space");
  files.failWrites = false;
  await drafts.flush();
  expect(drafts.readDraftUnsaved(deploymentId, userId, threadId)).toBe(false);
  const reopened = open(files).drafts;
  await reopened.load();
  expect(reopened.readDraft(deploymentId, userId, threadId)?.text).toBe("hold these words");
});

it("rejects the original flush when a mid-write edit cannot be saved", async () => {
  const files = new FlakyFilesystem();
  const write = files.writeFileAtomic.bind(files);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  vi.spyOn(files, "writeFileAtomic").mockImplementationOnce(async (path, data) => {
    started.resolve();
    await release.promise;
    await write(path, data);
    files.failWrites = true;
  });
  const { drafts } = open(files);
  await drafts.load();
  const firstEdit = drafts.writeDraft(deploymentId, userId, threadId, "first");
  const flush = expect(drafts.flush()).rejects.toThrow("no space");
  await started.promise;
  const laterEdit = expect(
    drafts.writeDraft(deploymentId, userId, threadId, "second"),
  ).rejects.toThrow("no space");
  release.resolve();
  await Promise.all([firstEdit, flush, laterEdit]);
});

it("folds debounced words into the send and leaves later edits beyond it", async () => {
  const { drafts, privateFiles } = open();
  await drafts.load();
  const writes = vi.spyOn(privateFiles, "writeFileAtomic");
  const edit = drafts.writeDraft(deploymentId, userId, threadId, "send the latest words", {
    debounce: true,
  });
  const revision = threadDraftRevision(drafts.readDraft(deploymentId, userId, threadId));
  const sent = drafts.consume(deploymentId, userId, threadId, revision!, undefined);
  const later = drafts.writeDraft(deploymentId, userId, threadId, "next message", {
    debounce: true,
  });
  await Promise.all([edit, sent, later]);
  expect(writes).toHaveBeenCalledTimes(2);
  await expect(sent).resolves.toBe(true);
  expect(drafts.readDraft(deploymentId, userId, threadId)?.text).toBe("next message");
});

it("limits text batching to a one-second wait and only notifies relevant subscriptions", async () => {
  vi.useFakeTimers();
  try {
    const { drafts, privateFiles } = open();
    await drafts.load();
    const writes = vi.spyOn(privateFiles, "writeFileAtomic");
    const firstKey = threadDraftKey(deploymentId, userId, threadId);
    const secondKey = threadDraftKey(deploymentId, userId, otherThreadId);
    const first = vi.fn();
    const second = vi.fn();
    const summary = vi.fn();
    drafts.subscribeKey(firstKey, first);
    drafts.subscribeKey(secondKey, second);
    drafts.subscribeSummary(summary);

    const edits = [];
    for (let index = 0; index < 10; index++) {
      edits.push(
        drafts.writeDraft(deploymentId, userId, threadId, `word ${index}`, { debounce: true }),
      );
      if (index < 9) await vi.advanceTimersByTimeAsync(100);
    }
    expect(first).toHaveBeenCalledTimes(10);
    expect(second).not.toHaveBeenCalled();
    expect(summary).toHaveBeenCalledTimes(1);
    expect(drafts.getKeyVersion(secondKey)).toBe(0);
    expect(drafts.getSummaryVersion()).toBe(1);
    await vi.advanceTimersByTimeAsync(99);
    expect(writes).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all(edits);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(summary).toHaveBeenCalledTimes(1);
    const version = drafts.getKeyVersion(firstKey);
    const other = drafts.writeDraft(deploymentId, userId, newTaskDraftKey("home"), "new task", {
      debounce: true,
    });
    await drafts.flush();
    await other;
    expect(drafts.getKeyVersion(firstKey)).toBe(version);
    expect(summary).toHaveBeenCalledTimes(1);
    await drafts.discardDraft(deploymentId, userId, threadId);
    expect(summary).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("re-materializes edits accepted during the retry delay", async () => {
  vi.useFakeTimers();
  try {
    const files = new MemoryPrivateFilesystem();
    const writes = vi.spyOn(files, "writeFileAtomic").mockRejectedValueOnce(new Error("busy"));
    const drafts = createThreadDraftStore({ filePath, privateFiles: files, now: () => new Date() });
    const first = drafts.writeDraft(deploymentId, userId, threadId, "original", { debounce: true });
    const flush = drafts.flush();
    await vi.advanceTimersByTimeAsync(149);
    expect(writes).toHaveBeenCalledTimes(1);
    const latest = drafts.writeDraft(deploymentId, userId, threadId, "latest", { debounce: true });
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([first, flush, latest]);
    expect(writes).toHaveBeenCalledTimes(2);
    expect(new TextDecoder().decode((await files.readFile(filePath, 16_384))!)).toContain(
      '"text":"latest"',
    );
  } finally {
    vi.useRealTimers();
  }
});

it("saves an oversized draft’s files only when its words fit with them", async () => {
  const { drafts, privateFiles } = open();
  await drafts.load();
  const file = {
    attachmentId: "att:new",
    localUri: "file:///new.draft",
    mediaType: "text/plain",
    name: "new.txt",
    sizeBytes: 10,
    status: "ready" as const,
  };
  await drafts.writeDraft(deploymentId, userId, threadId, "Send this to everyone");
  const original = drafts.readDraft(deploymentId, userId, threadId);
  const paste = "字".repeat(3_500_000);
  const write = vi.spyOn(privateFiles, "writeFileAtomic");
  await drafts.writeDraft(deploymentId, userId, threadId, paste);
  await drafts.writeDraftAttachments(deploymentId, userId, threadId, [file]);
  await drafts.writeDraftPlaces(deploymentId, userId, threadId, [phone]);
  await drafts.flush();
  expect(write).not.toHaveBeenCalled();
  expect(drafts.readDraftUnsaved(deploymentId, userId, threadId)).toBe(true);
  const live = drafts.readDraft(deploymentId, userId, threadId);
  expect(live?.text === paste).toBe(true);
  expect(live?.attachments).toEqual([file]);
  expect(live?.places).toEqual([phone]);
  await drafts.writeDraft(deploymentId, userId, otherThreadId, "Ready");
  const reopened = open(privateFiles).drafts;
  await reopened.load();
  expect(reopened.readDraft(deploymentId, userId, threadId)).toEqual(original);
  expect(reopened.readDraft(deploymentId, userId, otherThreadId)?.text).toBe("Ready");
  await drafts.writeDraft(deploymentId, userId, threadId, "Keep this private");
  expect(drafts.readDraftUnsaved(deploymentId, userId, threadId)).toBe(false);
  const shortened = open(privateFiles).drafts;
  await shortened.load();
  expect(shortened.readDraft(deploymentId, userId, threadId)).toMatchObject({
    text: "Keep this private",
    attachments: [file],
    places: [phone],
  });
});

it("clearing a paste over the file cap removes the previous words on restart", async () => {
  const { drafts, privateFiles } = open();
  await drafts.load();
  await drafts.writeDraft(deploymentId, userId, threadId, "Old");
  await drafts.writeDraft(deploymentId, userId, threadId, "字".repeat(3_500_000));
  await drafts.writeDraft(deploymentId, userId, threadId, "");
  await drafts.flush();
  const reopened = open(privateFiles).drafts;
  await reopened.load();
  expect(reopened.readDraft(deploymentId, userId, threadId)).toBeNull();
});

it("retains a released draft even at the maximum JSON escaping cost", async () => {
  const { drafts, privateFiles } = open();
  const previous = "\u0000".repeat(messageTextPartMaxLength);
  privateFiles.put(
    filePath,
    JSON.stringify({
      schemaVersion: 4,
      pending: {},
      drafts: {
        [threadDraftKey(deploymentId, userId, threadId)]: {
          text: previous,
          updatedAt: "2026-09-14T12:00:00.000Z",
          userId,
        },
      },
    }),
  );
  await drafts.load();
  expect(drafts.readDraftUnsaved(deploymentId, userId, threadId)).toBe(false);
  await drafts.writeDraft(deploymentId, userId, threadId, previous + "a");
  expect(drafts.readDraftUnsaved(deploymentId, userId, threadId)).toBe(true);
  await drafts.writeDraft(deploymentId, userId, otherThreadId, "Ready");
  const reopened = open(privateFiles).drafts;
  await reopened.load();
  expect(reopened.readDraft(deploymentId, userId, threadId)?.text === previous).toBe(true);
  expect(reopened.readDraft(deploymentId, userId, otherThreadId)?.text).toBe("Ready");
});

it("crossing 10 MiB in stages leaves an unrelated short draft writable", async () => {
  const { drafts, privateFiles } = open();
  await drafts.load();
  const almost = "x".repeat(10 * 1024 * 1024 - 450);
  await drafts.writeDraft(deploymentId, userId, threadId, almost);
  expect(drafts.readDraftUnsaved(deploymentId, userId, threadId)).toBe(true);
  const paste = almost + "x".repeat(500);
  await drafts.writeDraft(deploymentId, userId, threadId, paste);
  expect(drafts.readDraft(deploymentId, userId, threadId)?.text === paste).toBe(true);
  await drafts.writeDraft(deploymentId, userId, otherThreadId, "Ready");
  const reopened = open(privateFiles).drafts;
  await reopened.load();
  expect(reopened.readDraft(deploymentId, userId, otherThreadId)?.text).toBe("Ready");
});
