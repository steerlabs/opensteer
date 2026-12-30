import { MemoryPrivateFilesystem } from "@opensteer/client/test-support";
import { clientLoginId, type ClientScope } from "@opensteer/client/connections";
import {
  BrowserPageContentPartSchema,
  BrowserSessionIdSchema,
  createId,
  MessageIdSchema,
  messageTextPartMaxLength,
  PhoneContentPartSchema,
  TabIdSchema,
  ThreadIdSchema,
  type ArtifactContentPart,
  type ContentPart,
  type MessageView,
  type PlaceContentPart,
} from "@opensteer/core";
import { describe, expect, it } from "vitest";
import {
  createThreadDraftStore,
  maxDraftPlaces,
  threadDraftRevision,
  type DraftAttachment,
} from "./thread-drafts.js";

const deploymentId = "dep_0192f4a1-1111-4000-8000-000000000001";
const userId = "usr_0192f4a1-aaaa-4000-8000-00000000000a";
const otherUserId = "usr_0192f4a1-bbbb-4000-8000-00000000000b";
const threadId = ThreadIdSchema.parse("thr_0192f4a1-2222-4000-8000-000000000002");
const filePath = "/private/drafts-v3.json";

const scopeOf = (viewerId = userId): ClientScope => ({
  authorityKey: "https://home.test",
  deploymentId,
  loginId: clientLoginId("login-1"),
  viewerId,
});

const fileA: ArtifactContentPart = {
  type: "artifact",
  artifactId: "art_plan_a",
  name: "plan.txt",
  mediaType: "text/plain",
  sizeBytes: 19,
};
const fileB: ArtifactContentPart = {
  type: "artifact",
  artifactId: "art_plan_b",
  name: "notes.txt",
  mediaType: "text/plain",
  sizeBytes: 27,
};
const sessionId = BrowserSessionIdSchema.parse("bsn_0192f4a1-1111-4000-8000-000000000011");
const tabA = TabIdSchema.parse("tab_0192f4a1-1111-4000-8000-000000000010");
const pageDoc1: PlaceContentPart = BrowserPageContentPartSchema.parse({
  type: "browser-page",
  sessionId,
  tabId: tabA,
  documentId: "doc_1",
  title: "First doc",
  url: "https://example.test/1",
});
const pageDoc2: PlaceContentPart = BrowserPageContentPartSchema.parse({
  type: "browser-page",
  sessionId,
  tabId: tabA,
  documentId: "doc_2",
  title: "Second doc",
  url: "https://example.test/2",
});
const phonePlace: PlaceContentPart = PhoneContentPartSchema.parse({
  type: "phone",
  machineId: createId("device"),
  display: "main",
  name: "Test Phone",
});

const msgA = createId("message");
const msgB = createId("message");
const msgEmpty = createId("message");
const msgFile = createId("message");
const msgPlace = createId("message");
const msgSub = createId("message");
const msgTamper = createId("message");
const msgBig = createId("message");
const msgFiles = createId("message");
const msgPlaces = createId("message");
const msgTab = createId("message");
const msgQ = createId("message");
const msgHold = createId("message");
const msgBound = createId("message");
const msgOtherUser = createId("message");
const msgQueued = createId("message");
const msgDebounce = createId("message");

function sourceMessage(overrides?: {
  readonly id?: string;
  readonly text?: string;
  readonly parts?: readonly ContentPart[];
  readonly quoteMessageId?: string;
}): Pick<MessageView, "id" | "content" | "quote"> {
  const parts: ContentPart[] = [
    ...(overrides?.text === ""
      ? []
      : [{ type: "text" as const, text: overrides?.text ?? "  Selected" }]),
    ...(overrides?.parts ?? [fileA]),
  ];
  return {
    id: MessageIdSchema.parse(overrides?.id ?? "msg_0192f4a1-3333-4000-8000-000000000001"),
    content: parts,
    ...(overrides?.quoteMessageId
      ? {
          quote: {
            messageId: MessageIdSchema.parse(overrides.quoteMessageId),
            threadId,
            excerpt: "Quoted excerpt",
            author: { kind: "human", principalId: userId, displayName: "Author" },
          },
        }
      : {}),
  };
}

class HookedFilesystem extends MemoryPrivateFilesystem {
  onWrite: ((path: string, content: Uint8Array | string) => Promise<void> | void) | null = null;
  onRead:
    | ((
        path: string,
        maxBytes: number,
      ) => Promise<Uint8Array | null | "passthrough"> | "passthrough")
    | null = null;

  override async readFile(path: string, maxBytes: number): Promise<Uint8Array | null> {
    if (this.onRead) {
      const value = await this.onRead(path, maxBytes);
      if (value !== "passthrough") return value;
    }
    return super.readFile(path, maxBytes);
  }

  readBaseFile(path: string, maxBytes: number): Promise<Uint8Array | null> {
    return super.readFile(path, maxBytes);
  }

  override async writeFileAtomic(path: string, content: Uint8Array | string): Promise<void> {
    if (this.onWrite) await this.onWrite(path, content);
    await super.writeFileAtomic(path, content);
  }
}

function open(privateFiles: MemoryPrivateFilesystem = new HookedFilesystem()) {
  return {
    privateFiles,
    drafts: createThreadDraftStore({
      filePath,
      now: () => new Date("2026-12-29T08:00:00.000Z"),
      privateFiles,
      saveRetryDelaysMs: [],
    }),
  };
}

describe("ThreadDraftStore.saveRewind", () => {
  it("saves two distinct messages in order, reuses the first on retry without duplicating, and survives reopen", async () => {
    const fs = new HookedFilesystem();
    const { drafts } = open(fs);
    await drafts.load();

    const first = sourceMessage({ id: msgA, text: "  Selected", parts: [fileA, phonePlace] });
    const second = sourceMessage({ id: msgB, text: "Second", parts: [fileB] });

    expect(await drafts.saveRewind(deploymentId, userId, threadId, first)).toBe(true);
    expect(await drafts.saveRewind(deploymentId, userId, threadId, second)).toBe(true);
    expect(await drafts.saveRewind(deploymentId, userId, threadId, first)).toBe(true);

    const reopened = open(fs).drafts;
    await reopened.load();
    const kept = reopened.readDraft(deploymentId, userId, threadId);
    expect(kept?.text).toBe("  Selected\n\nSecond");
    expect(kept?.attachments?.map((a) => a.attachmentId)).toEqual([
      fileB.artifactId,
      fileA.artifactId,
    ]);
    expect(kept?.places).toEqual([phonePlace]);
    expect(kept?.rewindReturns?.map((r) => r.messageId)).toEqual([msgA, msgB]);
  });

  it("tracks both identical returns through prefix edits after a failed readback", async () => {
    const fs = new HookedFilesystem();
    const { drafts } = open(fs);
    await drafts.load();
    await drafts.writeDraft(deploymentId, userId, threadId, "Unsent");
    const first = sourceMessage({ id: msgA, text: "Selected", parts: [fileA] });
    const second = sourceMessage({ id: msgB, text: "Selected", parts: [fileB] });
    expect(await drafts.saveRewind(deploymentId, userId, threadId, first)).toBe(true);
    fs.onRead = () => {
      throw new Error("readback failed");
    };
    expect(await drafts.saveRewind(deploymentId, userId, threadId, second)).toBe(false);
    fs.onRead = null;

    for (const prefix of ["Unsent!", "Plan"]) {
      const text = `${prefix}\n\nSelected\n\nSelected`;
      await drafts.writeDraft(deploymentId, userId, threadId, text);
      expect(await drafts.saveRewind(deploymentId, userId, threadId, second)).toBe(true);
      expect(await drafts.saveRewind(deploymentId, userId, threadId, first)).toBe(true);
      const kept = drafts.readDraft(deploymentId, userId, threadId)!;
      expect(kept.text).toBe(text);
      expect(kept.rewindReturns?.map((entry) => entry.textStart)).toEqual([
        prefix.length + 2,
        prefix.length + 2 + "Selected\n\n".length,
      ]);
      expect(kept.attachments?.map((item) => item.attachmentId)).toEqual([
        fileB.artifactId,
        fileA.artifactId,
      ]);
    }

    // Removing the second return must not transfer its marker to the first.
    await drafts.writeDraft(deploymentId, userId, threadId, "Next\n\nSelected");
    expect(await drafts.saveRewind(deploymentId, userId, threadId, second)).toBe(true);
    expect(drafts.readDraft(deploymentId, userId, threadId)?.text).toBe(
      "Next\n\nSelected\n\nSelected",
    );
  });

  it("supports attachment-only and place-only messages and rejects empty messages", async () => {
    const fs = new HookedFilesystem();
    const { drafts } = open(fs);
    await drafts.load();

    const empty = sourceMessage({ id: msgEmpty, text: "", parts: [] });
    expect(await drafts.saveRewind(deploymentId, userId, threadId, empty)).toBe(false);
    expect(drafts.readDraft(deploymentId, userId, threadId)).toBeNull();

    const fileOnly = sourceMessage({ id: msgFile, text: "", parts: [fileA] });
    expect(await drafts.saveRewind(deploymentId, userId, threadId, fileOnly)).toBe(true);
    expect(drafts.readDraft(deploymentId, userId, threadId)?.text).toBe("");
    expect(
      drafts.readDraft(deploymentId, userId, threadId)?.attachments?.map((a) => a.name),
    ).toEqual(["plan.txt"]);

    const placeOnly = sourceMessage({ id: msgPlace, text: "", parts: [phonePlace] });
    expect(await drafts.saveRewind(deploymentId, userId, threadId, placeOnly)).toBe(true);
    expect(drafts.readDraft(deploymentId, userId, threadId)?.places).toEqual([phonePlace]);
  });

  it("invalidates rewind proof when text is edited or removed, even if held text contains a matching substring", async () => {
    const fs = new HookedFilesystem();
    const { drafts } = open(fs);
    await drafts.load();
    await drafts.writeDraft(deploymentId, userId, threadId, "do not proceed");

    const msg = sourceMessage({ id: msgSub, text: "proceed", parts: [] });
    // Late abort after disk write.
    fs.onRead = () => {
      throw new Error("readback abort");
    };
    expect(await drafts.saveRewind(deploymentId, userId, threadId, msg)).toBe(false);
    fs.onRead = null;

    // Delete the appended paragraph via debounced typing, leaving only "do not proceed".
    const pendingDelete = drafts.writeDraft(deploymentId, userId, threadId, "do not proceed", {
      debounce: true,
    });
    expect(drafts.readDraft(deploymentId, userId, threadId)?.rewindReturns).toBeUndefined();

    // Even if disk write fails on retry before debounce fires, saveRewind MUST return false.
    fs.onWrite = () => {
      throw new Error("disk full");
    };
    expect(await drafts.saveRewind(deploymentId, userId, threadId, msg)).toBe(false);
    await expect(pendingDelete).rejects.toThrow();

    // Once storage recovers and the debounced deletion flushes, retry re-appends "proceed" at the trailing span.
    fs.onWrite = null;
    await drafts.flush();
    expect(drafts.readDraft(deploymentId, userId, threadId)?.text).toBe("do not proceed");
    expect(await drafts.saveRewind(deploymentId, userId, threadId, msg)).toBe(true);
    const saved = drafts.readDraft(deploymentId, userId, threadId)!;
    expect(saved.text).toBe("do not proceed\n\nproceed");
    expect(saved.rewindReturns).toHaveLength(1);
    expect(
      saved.text.slice(saved.rewindReturns![0]!.textStart, saved.rewindReturns![0]!.textEnd),
    ).toBe("proceed");
  });

  it("detects disk tampering on readback even if a marker remains", async () => {
    const fs = new HookedFilesystem();
    const { drafts } = open(fs);
    await drafts.load();
    await drafts.writeDraft(deploymentId, userId, threadId, "do not proceed");
    const msg = sourceMessage({ id: msgTamper, text: "proceed", parts: [] });

    // Tamper with the readback payload so only "do not proceed" appears while keeping the marker.
    fs.onRead = async (path, maxBytes) => {
      const raw = await fs.readBaseFile(path, maxBytes);
      if (!raw) return null;
      const parsed = JSON.parse(new TextDecoder().decode(raw)) as {
        drafts: Record<string, { text: string }>;
      };
      const entryKey = `${deploymentId}:${userId}:${threadId}`;
      if (parsed.drafts[entryKey]) {
        parsed.drafts[entryKey].text = "do not proceed";
      }
      return new TextEncoder().encode(JSON.stringify(parsed));
    };

    expect(await drafts.saveRewind(deploymentId, userId, threadId, msg)).toBe(false);
  });

  it("refuses over-limit text, attachments, or places, conflicting tab documents, and conflicting quotes without altering disk", async () => {
    const fs = new HookedFilesystem();
    const { drafts } = open(fs);
    await drafts.load();

    // Text limit
    await drafts.writeDraft(
      deploymentId,
      userId,
      threadId,
      "a".repeat(messageTextPartMaxLength - 2),
    );
    expect(
      await drafts.saveRewind(
        deploymentId,
        userId,
        threadId,
        sourceMessage({ id: msgBig, text: "overflow", parts: [] }),
      ),
    ).toBe(false);
    await drafts.discardDraft(deploymentId, userId, threadId);

    // Attachment limit (10 existing + 1 new = 11 > 10)
    const tenFiles: DraftAttachment[] = Array.from({ length: 10 }, (_, i) => ({
      attachmentId: `art_existing_${i}`,
      localUri: null,
      mediaType: "text/plain",
      name: `file-${i}.txt`,
      sizeBytes: 1,
      status: "ready",
    }));
    await drafts.writeDraftAttachments(deploymentId, userId, threadId, tenFiles);
    expect(
      await drafts.saveRewind(deploymentId, userId, threadId, sourceMessage({ id: msgFiles })),
    ).toBe(false);
    await drafts.discardDraft(deploymentId, userId, threadId);

    // Place limit (16 existing + 1 new = 17 > 16)
    const sixteenPlaces: PlaceContentPart[] = Array.from({ length: maxDraftPlaces }, (_, i) =>
      PhoneContentPartSchema.parse({
        type: "phone",
        machineId: createId("device"),
        display: `d-${i}`,
        name: `Phone ${i}`,
      }),
    );
    await drafts.writeDraftPlaces(deploymentId, userId, threadId, sixteenPlaces);
    expect(
      await drafts.saveRewind(
        deploymentId,
        userId,
        threadId,
        sourceMessage({ id: msgPlaces, text: "", parts: [phonePlace] }),
      ),
    ).toBe(false);
    await drafts.discardDraft(deploymentId, userId, threadId);

    // Conflicting document on same tab
    await drafts.writeDraftPlaces(deploymentId, userId, threadId, [pageDoc2]);
    expect(
      await drafts.saveRewind(
        deploymentId,
        userId,
        threadId,
        sourceMessage({ id: msgTab, text: "Check", parts: [pageDoc1] }),
      ),
    ).toBe(false);
    expect(drafts.readDraft(deploymentId, userId, threadId)?.places).toEqual([pageDoc2]);
    await drafts.discardDraft(deploymentId, userId, threadId);

    // Conflicting quote
    const quoteA = createId("message");
    const quoteB = createId("message");
    await drafts.writeDraftQuote(deploymentId, userId, threadId, {
      attribution: "A",
      excerpt: "A",
      messageId: quoteA,
    });
    expect(
      await drafts.saveRewind(
        deploymentId,
        userId,
        threadId,
        sourceMessage({ id: msgQ, text: "Reply", parts: [], quoteMessageId: quoteB }),
      ),
    ).toBe(false);
    expect(drafts.readDraft(deploymentId, userId, threadId)?.quote?.messageId).toBe(quoteA);
  });

  it("refuses bound/queued revisions, active quote holds, and unsaved drafts, and isolates users", async () => {
    const fs = new HookedFilesystem();
    const { drafts } = open(fs);
    await drafts.load();

    // Active quote hold (send finishing dictation)
    await drafts.writeDraft(deploymentId, userId, threadId, "Sending now");
    const release = drafts.holdReplyQuote(deploymentId, userId, threadId)!;
    expect(
      await drafts.saveRewind(deploymentId, userId, threadId, sourceMessage({ id: msgHold })),
    ).toBe(false);
    release();

    // Bound send revision
    const revision = threadDraftRevision(drafts.readDraft(deploymentId, userId, threadId))!;
    await drafts.bindSend(scopeOf(), threadId, revision);
    expect(
      await drafts.saveRewind(deploymentId, userId, threadId, sourceMessage({ id: msgBound })),
    ).toBe(false);

    // Different user's draft is unaffected and isolated
    expect(
      await drafts.saveRewind(
        deploymentId,
        otherUserId,
        threadId,
        sourceMessage({ id: msgOtherUser, text: "Other user", parts: [] }),
      ),
    ).toBe(true);
    expect(drafts.readDraft(deploymentId, userId, threadId)?.text).toBe("Sending now");
    expect(drafts.readDraft(deploymentId, otherUserId, threadId)?.text).toBe("Other user");

    // isQueued callback refusal
    await drafts.discardDraft(deploymentId, userId, threadId);
    await drafts.writeDraft(deploymentId, userId, threadId, "In outbox");
    expect(
      await drafts.saveRewind(deploymentId, userId, threadId, sourceMessage({ id: msgQueued }), {
        isQueued: () => true,
      }),
    ).toBe(false);
  });

  it("folds debounced typing atomically with the rewind and preserves rewind proof when an existing upload finishes", async () => {
    const fs = new HookedFilesystem();
    const { drafts } = open(fs);
    await drafts.load();

    const localFile: DraftAttachment = {
      attachmentId: null,
      localUri: "file:///private/drafts/22222222-2222-4222-8222-222222222222.draft",
      mediaType: "text/plain",
      name: "draft.txt",
      sizeBytes: 5,
      status: "uploading",
    };
    await drafts.writeDraftAttachments(deploymentId, userId, threadId, [localFile]);
    // Debounced text edit (still in overlay, not yet persisted).
    const pendingText = drafts.writeDraft(deploymentId, userId, threadId, "Debounced", {
      debounce: true,
    });
    const msg = sourceMessage({ id: msgDebounce, text: "Selected", parts: [fileA] });
    expect(await drafts.saveRewind(deploymentId, userId, threadId, msg)).toBe(true);
    await pendingText;

    // Existing pending upload lands later via writeDraftAttachments with previous baseline.
    const uploadedFile: DraftAttachment = {
      ...localFile,
      attachmentId: "att_uploaded_2",
      status: "ready",
    };
    await drafts.writeDraftAttachments(deploymentId, userId, threadId, [uploadedFile], [localFile]);

    const reopened = open(fs).drafts;
    await reopened.load();
    const kept = reopened.readDraft(deploymentId, userId, threadId)!;
    expect(kept.text).toBe("Debounced\n\nSelected");
    expect(kept.attachments?.map((a) => [a.name, a.status, a.attachmentId])).toEqual([
      ["plan.txt", "staged", fileA.artifactId],
      ["draft.txt", "ready", "att_uploaded_2"],
    ]);
    // Rewind proof survived the upload landing, so explicit retry still does not duplicate.
    expect(await reopened.saveRewind(deploymentId, userId, threadId, msg)).toBe(true);
    expect(reopened.readDraft(deploymentId, userId, threadId)?.text).toBe("Debounced\n\nSelected");
  });

  it("keeps rewind verifiable when source omits optional sizeBytes and fast or later recheck fills it, while rejecting mismatched explicit sizes", async () => {
    const fs = new HookedFilesystem();
    const { drafts } = open(fs);
    await drafts.load();

    const unsizedFile: ArtifactContentPart = {
      type: "artifact",
      artifactId: "art_unsized_1",
      name: "report.pdf",
      mediaType: "application/pdf",
    };
    const msgUnsized = sourceMessage({
      id: createId("message"),
      text: "  Unsized attachment",
      parts: [unsizedFile],
    });

    // Fast recheck: simulate getAttachment resolving sizeBytes: 9 as soon as saveRewind publishes.
    const complete = drafts.reserveEdit(deploymentId, userId, threadId);
    let fastRechecked = false;
    const entryKey = `${deploymentId}:${userId}:${threadId}`;
    const unsub = drafts.subscribeKey(entryKey, () => {
      if (fastRechecked) return;
      const current = drafts.readDraft(deploymentId, userId, threadId);
      if (current?.attachments?.some((a) => a.attachmentId === unsizedFile.artifactId)) {
        fastRechecked = true;
        void complete((draft) => {
          const attachments = draft?.attachments;
          if (!attachments) return null;
          return {
            attachments: attachments.map((item) =>
              item.attachmentId === unsizedFile.artifactId
                ? { ...item, sizeBytes: 9, status: "ready" as const }
                : item,
            ),
          };
        });
      }
    });

    expect(await drafts.saveRewind(deploymentId, userId, threadId, msgUnsized)).toBe(true);
    unsub();
    await drafts.flush();

    // After reopen, retry must still verify and reuse the saved return with sizeBytes: 9 without duplicating.
    const reopened = open(fs).drafts;
    await reopened.load();
    expect(reopened.readDraft(deploymentId, userId, threadId)?.attachments?.[0]?.sizeBytes).toBe(9);
    expect(await reopened.saveRewind(deploymentId, userId, threadId, msgUnsized)).toBe(true);
    expect(reopened.readDraft(deploymentId, userId, threadId)?.text).toBe("  Unsized attachment");

    // Negative control: when source explicitly specifies sizeBytes, a mismatched size on disk or in held draft is refused.
    const explicitMismatch = sourceMessage({
      id: createId("message"),
      text: "Explicit size",
      parts: [{ ...unsizedFile, sizeBytes: 42 }],
    });
    expect(await reopened.saveRewind(deploymentId, userId, threadId, explicitMismatch)).toBe(false);
    expect(reopened.readDraft(deploymentId, userId, threadId)?.text).toBe("  Unsized attachment");

    // Negative control: disk tampering on an explicit-size attachment still fails readback verification.
    await reopened.discardDraft(deploymentId, userId, threadId);
    const explicitMsg = sourceMessage({
      id: createId("message"),
      text: "Sized check",
      parts: [fileA],
    });
    fs.onRead = async (path, maxBytes) => {
      const raw = await fs.readBaseFile(path, maxBytes);
      if (!raw) return null;
      const parsed = JSON.parse(new TextDecoder().decode(raw)) as {
        drafts: Record<string, { attachments?: { sizeBytes: number }[] }>;
      };
      const entry = parsed.drafts[entryKey];
      if (entry?.attachments?.[0]) entry.attachments[0].sizeBytes = 999;
      return new TextEncoder().encode(JSON.stringify(parsed));
    };
    expect(await reopened.saveRewind(deploymentId, userId, threadId, explicitMsg)).toBe(false);
  });

  it("preserves rewind proof across outbox restoreMessage so retry does not append a second copy", async () => {
    const fs = new HookedFilesystem();
    const { drafts } = open(fs);
    await drafts.load();

    const msg = sourceMessage({
      id: createId("message"),
      text: "  Selected",
      parts: [fileA],
    });
    // Late abort after local save, before any rewind.
    fs.onRead = () => {
      throw new Error("late abort");
    };
    expect(await drafts.saveRewind(deploymentId, userId, threadId, msg)).toBe(false);
    fs.onRead = null;

    // A refused/queued outbox send is restored above the draft before rewind retry.
    const outcome = await drafts.restoreMessage(scopeOf(), {
      attempted: false,
      command: {
        content: [{ type: "text", text: "Queued words" }],
        delivery: "queue",
        idempotencyKey: "msg_outbox_restore_1",
        threadId,
        type: "thread.sendMessage",
      },
      createdAt: "2026-12-29T08:00:00.000Z",
      localId: "msg_outbox_restore_1",
      order: 1,
      phase: "restoring",
    });
    expect(outcome).toBe("restored");
    expect(drafts.readDraft(deploymentId, userId, threadId)?.text).toBe(
      "Queued words\n\n  Selected",
    );

    // Retry of the same rewind must recognize the shifted return without duplicating it.
    const reopened = open(fs).drafts;
    await reopened.load();
    expect(await reopened.saveRewind(deploymentId, userId, threadId, msg)).toBe(true);
    expect(reopened.readDraft(deploymentId, userId, threadId)?.text).toBe(
      "Queued words\n\n  Selected",
    );
    expect(
      reopened.readDraft(deploymentId, userId, threadId)?.attachments?.map((a) => a.attachmentId),
    ).toEqual([fileA.artifactId]);
  });
});
