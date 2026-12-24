import { randomUUID } from "node:crypto";
import { BrowserSurfaceIdSchema, type BrowserClientMessage } from "@opensteer/protocol";
import {
  EditingClipboardItemsSchema,
  editingClipboardMaxBytes,
  editingClipboardPartMaxBytes,
} from "@opensteer/protocol/editing";
import { expect, it, vi } from "vitest";
import type { BrowserPage, EngineClipboardItem, PageClipboardWriter } from "./backend.js";
import {
  ClipboardParts,
  engineClipboardCoordinator,
  pageClipboardWriteCoordinator,
} from "./editing-clipboard.js";

type Paste = Extract<BrowserClientMessage, { type: "clipboard.paste-data" }>;

// Near-cap sizes are checked here, where reassembly is what the cap governs: a
// real browser spends CPU in proportion to the payload, so a near-cap paste
// there outlasts any fixed wait on a loaded machine.
function nearCapPaste(sizes: readonly number[]) {
  const message: Paste = {
    type: "clipboard.paste-data",
    surfaceId: BrowserSurfaceIdSchema.parse("page-1"),
    operationId: randomUUID(),
    items: sizes.map((size, index) => ({ type: index ? "text/plain" : "image/png", size })),
    contextId: randomUUID(),
  };
  const bytes = Buffer.alloc(sizes.reduce((total, size) => total + size, 0));
  let n = 123456789;
  for (let index = 0; index < bytes.length; index++) {
    n ^= n << 13;
    n ^= n >>> 17;
    n ^= n << 5;
    bytes[index] = n & 255;
  }
  const send = (parts: ClipboardParts, data = bytes) => {
    for (let index = 0; index * editingClipboardPartMaxBytes < data.length; index++)
      parts.part({
        type: "clipboard.part",
        part: {
          operationId: message.operationId,
          index,
          data: data
            .subarray(
              index * editingClipboardPartMaxBytes,
              (index + 1) * editingClipboardPartMaxBytes,
            )
            .toString("base64"),
        },
      });
  };
  return { message, bytes, send };
}

it("contains a refused paste's failed outcome write and releases its bounded staging", async () => {
  const outcomes: string[] = [];
  const parts = new ClipboardParts(async (_message, outcome) => {
    outcomes.push(outcome);
    throw new Error("The controller socket closed while reporting its refusal.");
  });
  const messages: Extract<BrowserClientMessage, { type: "clipboard.paste-data" }>[] = Array.from(
    { length: 5 },
    () => ({
      type: "clipboard.paste-data",
      surfaceId: BrowserSurfaceIdSchema.parse("page-1"),
      operationId: randomUUID(),
      items: [{ type: "text/plain", size: 1 }],
      contextId: randomUUID(),
    }),
  );
  try {
    for (const message of messages.slice(0, 4)) expect(parts.stage(message)).toBe(true);
    expect(parts.stage(messages[4]!)).toBe(false);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(outcomes).toEqual(["too-large"]);
  } finally {
    parts.cancel();
    await Promise.all(messages.slice(0, 4).map((message) => parts.take(message)));
  }
  expect(parts.stage(messages[4]!)).toBe(true);
  parts.cancel();
  await expect(parts.take(messages[4]!)).resolves.toBeNull();
});

it("reassembles a near-cap paste from its parts into the same bytes, item by item", async () => {
  const parts = new ClipboardParts(async () => {});
  const total = 30 * editingClipboardPartMaxBytes - 123;
  const paste = nearCapPaste([total - 1000, 1000]);
  expect(parts.stage(paste.message)).toBe(true);
  paste.send(parts);
  const items = await parts.take(paste.message);
  expect(items?.map((item) => item.type)).toEqual(["image/png", "text/plain"]);
  expect(Buffer.concat(items!.map((item) => item.bytes)).equals(paste.bytes)).toBe(true);
  expect(Buffer.from(items![1]!.bytes).equals(paste.bytes.subarray(total - 1000))).toBe(true);
});

it("accepts a paste of exactly the cap and refuses one byte more", async () => {
  expect(
    EditingClipboardItemsSchema.safeParse([{ type: "image/png", size: editingClipboardMaxBytes }])
      .success,
  ).toBe(true);
  expect(
    EditingClipboardItemsSchema.safeParse([
      { type: "image/png", size: editingClipboardMaxBytes - 1 },
      { type: "text/plain", size: 2 },
    ]).success,
  ).toBe(false);

  const parts = new ClipboardParts(async () => {});
  const exact = nearCapPaste([editingClipboardMaxBytes]);
  expect(parts.stage(exact.message)).toBe(true);
  exact.send(parts);
  const [exactItem] = (await parts.take(exact.message)) ?? [];
  expect(exactItem && Buffer.from(exactItem.bytes).equals(exact.bytes)).toBe(true);

  const outcomes: string[] = [];
  const over = new ClipboardParts(async (_message, outcome) => {
    outcomes.push(outcome);
  });
  const declared = nearCapPaste([editingClipboardMaxBytes]);
  expect(over.stage(declared.message)).toBe(true);
  const last = editingClipboardMaxBytes / editingClipboardPartMaxBytes - 1;
  declared.send(over, declared.bytes.subarray(0, last * editingClipboardPartMaxBytes));
  // The final part carries one byte more than the paste declared.
  over.part({
    type: "clipboard.part",
    part: {
      operationId: declared.message.operationId,
      index: last,
      data: Buffer.concat([
        declared.bytes.subarray(last * editingClipboardPartMaxBytes),
        Buffer.from([0]),
      ]).toString("base64"),
    },
  });
  await expect(over.take(declared.message)).resolves.toBeNull();
  expect(outcomes).toEqual(["too-large"]);
});

it("coordinates read-only page clipboard writes across owners and invalidates on agent or rival input", async () => {
  let latestPublish: ((items: readonly EngineClipboardItem[]) => Promise<void>) | null = null;
  let invalidated = 0;
  let finished = 0;
  const writer: PageClipboardWriter = {
    begin: async (_page, _owner, publish) => {
      latestPublish = publish;
      return {
        invalidate: () => {
          invalidated++;
        },
        finish: async () => {
          finished++;
        },
      };
    },
  };
  const page = { isClosed: () => false } as unknown as BrowserPage;
  const coordinator = pageClipboardWriteCoordinator(writer);
  const delivered: string[] = [];
  const item = (text: string): readonly EngineClipboardItem[] => [
    { type: "text/plain", bytes: new TextEncoder().encode(text) },
  ];

  // Happy path: owner A triggers write and receives items.
  await coordinator.begin(page, "viewer-a", async (items) => {
    delivered.push(new TextDecoder().decode(items[0]!.bytes));
  });
  await latestPublish!(item("first-copy"));
  expect(delivered).toEqual(["first-copy"]);

  // Rival input invalidates owner A's scope; late callback is ignored.
  coordinator.invalidateOther("viewer-b");
  expect(invalidated).toBe(1);
  await latestPublish!(item("leaked-after-rival"));
  expect(delivered).toEqual(["first-copy"]);

  // Agent command invalidates and blocks new scopes while running.
  const endAgent = coordinator.agentStarted();
  await coordinator.begin(page, "viewer-a", async (items) => {
    delivered.push(new TextDecoder().decode(items[0]!.bytes));
  });
  expect(finished).toBe(1);
  endAgent();

  // After agent finishes, new scope works again and same-owner invalidateOther is a no-op.
  await coordinator.begin(page, "viewer-a", async (items) => {
    delivered.push(new TextDecoder().decode(items[0]!.bytes));
  });
  coordinator.invalidateOther("viewer-a");
  await latestPublish!(item("after-agent"));
  expect(delivered).toEqual(["first-copy", "after-agent"]);

  // Invalidation while writer.begin() is still awaiting discards the scope immediately.
  let resolveBegin!: () => void;
  const slowWriter: PageClipboardWriter = {
    begin: vi.fn(async (_page, _owner, publish) => {
      await new Promise<void>((resolve) => {
        resolveBegin = resolve;
      });
      latestPublish = publish;
      return {
        invalidate: () => {
          invalidated++;
        },
        finish: async () => {
          finished++;
        },
      };
    }),
  };
  const slowCoordinator = pageClipboardWriteCoordinator(slowWriter);
  const pendingBegin = slowCoordinator.begin(page, "viewer-a", async (items) => {
    delivered.push(new TextDecoder().decode(items[0]!.bytes));
  });
  await vi.waitFor(() => expect(resolveBegin).toBeTypeOf("function"));
  slowCoordinator.invalidateOther("viewer-b");
  resolveBegin();
  await pendingBegin;
  await latestPublish!(item("in-flight-invalidated"));
  expect(delivered).toEqual(["first-copy", "after-agent"]);
});

it.each(["open", "close"] as const)(
  "keeps a stalled %s fenced without holding ordinary input",
  async (phase) => {
    vi.useFakeTimers();
    const release = Promise.withResolvers<void>();
    const page = { isClosed: () => false } as unknown as BrowserPage;
    const close = vi.fn(async () => {
      if (phase === "close") await release.promise;
      return null;
    });
    const open = vi.fn(async () => {
      if (phase === "open") await release.promise;
      return { close };
    });
    const coordinator = engineClipboardCoordinator({ open });
    const action = vi.fn(async () => true);
    try {
      let ended = false;
      const work = coordinator.run(page, null, action).catch(() => {
        ended = true;
      });
      let free = false;
      const ordinary = coordinator.finish().then(() => {
        free = true;
      });
      await vi.advanceTimersByTimeAsync(5000);
      expect(free).toBe(true);
      expect(ended).toBe(true);
      await Promise.all([work, ordinary]);
      await coordinator.begin(page, async () => {});
      await expect(coordinator.run(page, null, action)).rejects.toThrow();
      expect(open).toHaveBeenCalledTimes(1);
      release.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(close).toHaveBeenCalledTimes(1);
      expect(action).toHaveBeenCalledTimes(phase === "open" ? 0 : 1);
      await expect(coordinator.run(page, null, action)).resolves.toMatchObject({ result: true });
      expect(close).toHaveBeenCalledTimes(2);
    } finally {
      release.resolve();
      vi.useRealTimers();
    }
  },
);

it("stays usable after a viewer that never takes what a page copied", async () => {
  vi.useFakeTimers();
  const page = { isClosed: () => false } as unknown as BrowserPage;
  const copied = [{ type: "text/plain", bytes: new Uint8Array([97]) }];
  const close = vi.fn(async () => copied);
  const coordinator = engineClipboardCoordinator({ open: vi.fn(async () => ({ close })) });
  const gone = Promise.withResolvers<void>();
  try {
    await coordinator.begin(page, () => gone.promise);
    const finished = coordinator.finish();
    await vi.advanceTimersByTimeAsync(5000);
    await finished;
    gone.reject(new Error("viewer left"));
    await vi.advanceTimersByTimeAsync(0);
    await expect(coordinator.run(page, null, async () => true)).resolves.toMatchObject({
      result: true,
    });
  } finally {
    vi.useRealTimers();
  }
});
